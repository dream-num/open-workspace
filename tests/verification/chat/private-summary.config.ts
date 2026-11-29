import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".", testMatch: "private-summary.pw.ts", workers: 1, retries: 0,
  outputDir: "../../../test-results/private-chat-summary",
  use: { channel: "chrome", viewport: { width: 1440, height: 900 } },
});
