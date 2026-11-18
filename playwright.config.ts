import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4382";
export default defineConfig({
  testDir: "./tests",
  workers: 1,
  use: { baseURL, channel: "chrome", viewport: { width: 1440, height: 900 } },
  webServer: {
    command: "pnpm preview --host 127.0.0.1 --port 4382 --strictPort",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
});
