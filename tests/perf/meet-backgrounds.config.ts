import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import base from "../../playwright.config.ts";

// Use only the directory, the accounts workspace and its preview. Never attach to another running test database.
const root = fileURLToPath(new URL("../../", import.meta.url));
function local(port: number) {
  const server = Array.isArray(base.webServer) && base.webServer.find(item => item.url?.startsWith(`http://127.0.0.1:${port}`));
  if (!server) throw Error(`Missing Playwright fixture on port ${port}`);
  return { ...server, cwd: root, reuseExistingServer: false };
}
const api = local(3012);
const secret = randomBytes(32).toString("hex");
const env: Record<string, string> = {
  ...api.env, WORKSPACE_DATA: ".data/test-meet-backgrounds",
  WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_GRANT_KEY: randomBytes(32).toString("hex"),
  WORKSPACE_RTC_MEDIA_URL: "http://127.0.0.1:39373",
};
delete env.WORKSPACE_CHAT_MATRIX_URL;
delete env.WORKSPACE_CHAT_MATRIX_JWT_KEY;

export default defineConfig({
  ...base, testDir: "..", testMatch: "meet-media.spec.ts", workers: 1, retries: 0, reporter: "list",
  webServer: [
    {
      command: "node services/media/main.ts", cwd: root, port: 39373,
      env: { PORT: "39373", WORKSPACE_RTC_MEDIA_SECRET: secret, WORKSPACE_RTC_LISTEN_IP: "127.0.0.1", WORKSPACE_RTC_WORKERS: "1" },
    },
    local(3011), { ...api, env }, local(4383),
  ],
});
