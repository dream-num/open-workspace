import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "private-thread.pw.ts",
  outputDir: "../../../test-results/private-mail-summary",
  workers: 1,
  retries: 0,
  use: { channel: "chrome", viewport: { width: 1440, height: 900 } },
});
