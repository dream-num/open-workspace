import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests", workers: 1, retries: 0, reporter: "list",
  use: { channel: "chrome", launchOptions: { args: ["--no-proxy-server", "--host-resolver-rules=MAP first-run.test 127.0.0.1"] } },
});
