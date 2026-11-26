import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { compose } from "../apps/api/src/server.ts";
import { signed } from "../connectors/slack/fixtures.ts";
import { slackConnector, slackSupport } from "../connectors/slack/index.ts";
import { admin } from "../modules/admin/server/index.ts";
import { ACCOUNTS_REPOSITORY } from "../modules/identity/server/repository.ts";
import { organization } from "../modules/organization/server/index.ts";
import { ORGANIZATION_REPOSITORY } from "../modules/organization/server/repository.ts";
import { CHAT_PLATFORMS } from "../platform/server-core/src/chat-platforms.ts";
import { readConfig } from "../platform/server-core/src/config.ts";
import type { ServerModule } from "../platform/server-core/src/module.ts";

const origin = "https://chat-setup.example.test";
const support = { ...slackSupport, identify: false };
const sessions = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
const fixture: ServerModule = {
  manifest: { id: "chatfixture", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS, ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY] },
  async start(_context, services) {
    services.get(CHAT_PLATFORMS).register({
      platform: "test-chat", supports: support, installation: () => undefined,
      connect: () => ({ ...slackConnector(), platform: "test-chat", supports: support,
        identify: () => ({ kind: "unsupported", feature: "identify" }), manifest: ({ appName, requestUrl }) => ({ appName, requestUrl }) }),
    });
    const accounts = services.get(ACCOUNTS_REPOSITORY);
    const organizations = services.get(ORGANIZATION_REPOSITORY);
    const now = Date.now();
    await organizations.putOrganization({ id: "second", name: "Second test organization", joinPolicy: "invitation", createdBy: "test", createdAt: now });
    for (const [i, workspace] of ["default", "second"].entries()) {
      const id = "setup-owner-" + i;
      await accounts.putUser({ id, name: id }, now, true);
      await organizations.putMember(workspace, id, "owner", "active", "test", now);
      await accounts.putSession(createHash("sha256").update(sessions[i]).digest("hex"), id, now, now + 3_600_000);
    }
    return {};
  },
};

let directory: string;
let server: Awaited<ReturnType<typeof compose>>;
test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-chat-setup-"));
  const { compose } = await import("../apps/api/src/server.ts");
  server = await compose(readConfig({
    WORKSPACE_DATA: directory, WORKSPACE_URL: origin, WORKSPACE_WEB_ROOT: resolve("dist"), WORKSPACE_AUTH: "accounts",
    WORKSPACE_DATABASE: "sqlite", WORKSPACE_WORKER: "off", WORKSPACE_TESTING: "1",
  }), [admin, organization, fixture]);
});
test.afterAll(async () => {
  try { await server?.close(); }
  finally { if (directory) await rm(directory, { recursive: true, force: true }); }
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`AGP-091: set up and remove a chat platform at ${viewport.width}x${viewport.height}`, async ({ page, context }, info) => {
    await page.setViewportSize(viewport);
    const signIn = (i: number) => context.addCookies([{ name: "__Host-ow_session", value: sessions[i], url: origin, secure: true, httpOnly: true }]);
    await signIn(0);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const secret = "test-only-signing-value", token = "test-only-bot-value";
    const containsCredential = (value: string) => value.includes(secret) || value.includes(token);
    let disclosed = false;
    page.on("console", message => { disclosed ||= containsCredential(message.text()); });
    page.on("pageerror", error => { disclosed ||= containsCredential(error.message); });
    // The shared preview uses HTTP. Deliver the built page and real API under the public HTTPS origin required for manifests.
    await page.route(origin + "/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      const result = await server.app.inject({
        method: req.method() as "GET" | "POST" | "PUT" | "DELETE", url: url.pathname + url.search,
        headers: { ...await req.allHeaders(), host: url.host }, payload: req.postDataBuffer() ?? undefined,
      });
      if (url.pathname.includes("/capabilities/identity.platform.")) disclosed ||= containsCredential(result.body);
      await route.fulfill({ status: result.statusCode, contentType: String(result.headers["content-type"] ?? ""), body: result.rawPayload });
    });
    await page.goto(origin + "/#/admin");
    await page.getByRole("main").getByRole("link", { name: "Chat platforms" }).click();
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "test-chat" })).toBeVisible();
    for (const [label, supported] of [["Thread replies", true], ["File replies", false], ["Automatic bot identification", false]] as const) {
      await expect(main.locator("dl div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd"))
        .toHaveText(supported ? "Supported" : "Not supported");
    }
    await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
    await info.attach("Chat platforms", { body: await page.screenshot(), contentType: "image/png" });
    await main.getByRole("link", { name: "Set up" }).click();
    const team = "test-team-" + viewport.width;
    await main.getByLabel("App name").fill("Example chat app");
    await main.getByLabel("Platform installation ID").fill(team);
    await main.getByRole("button", { name: "Generate configuration" }).click();
    const address = origin + "/workspace-api/chat-platforms/test-chat/" + team + "/events";
    await expect(main.getByLabel("Request address", { exact: true })).toHaveText(address);
    await main.getByRole("button", { name: "Copy App manifest" }).click();
    await expect(main.getByText("Copied", { exact: true })).toHaveCount(1);
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual({ appName: "Example chat app", requestUrl: address });
    await main.getByRole("button", { name: "Copy Request address" }).click();
    await expect(main.getByText("Copied", { exact: true })).toHaveCount(2);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
    const signing = main.getByLabel("Signing secret", { exact: true }), bot = main.getByLabel("Bot token", { exact: true });
    await expect(signing).toHaveAttribute("type", "password");
    await expect(bot).toHaveAttribute("type", "password");
    await signing.fill(secret);
    await bot.fill(token);
    await main.getByLabel("Bot user ID", { exact: true }).fill("test-bot");
    await main.getByRole("button", { name: "Save credentials" }).click();
    await expect(main.getByText("Set", { exact: true })).toHaveCount(2);
    expect(await signing.inputValue() === "").toBe(true);
    expect(await bot.inputValue() === "").toBe(true);
    await expect(main.getByText("Pending", { exact: true })).toBeVisible();
    await expect(main.getByText("Bot user ID: test-bot")).toBeVisible();
    const challenge = signed(JSON.stringify({ type: "url_verification", challenge: "test-challenge" }), String(Math.floor(Date.now() / 1000)), secret);
    const answer = await server.app.inject({ method: "POST", url: new URL(address).pathname,
      headers: { ...challenge.headers as Record<string, string>, "content-type": "application/json" }, payload: challenge.rawBody });
    expect(answer.statusCode).toBe(200);
    expect(answer.json().challenge === "test-challenge").toBe(true);
    const detail = page.url();
    // The current server exposes the state change via an administrator capability.
    const activated = await page.evaluate(async id => (await fetch("/workspace-api/capabilities/identity.platform.installation.update", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, state: "active" }),
    })).ok, detail.split("/").pop());
    expect(activated).toBe(true);
    await main.getByRole("button", { name: "Refresh status" }).click();
    await expect(main.getByText("Active", { exact: true })).toBeVisible();
    await info.attach("Installation", { body: await page.screenshot(), contentType: "image/png" });
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(containsCredential(await page.content())).toBe(false);

    await signIn(1);
    await page.reload();
    await expect(main.getByText("This installation or platform is unavailable.")).toBeVisible();
    await main.getByRole("link", { name: "Chat platforms" }).click();
    await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
    await signIn(0);
    await page.reload();
    const row = main.getByRole("row").filter({ has: page.getByRole("link", { name: team }) });
    await expect(row).toContainText("Active");
    await row.getByRole("link").click();
    await expect(main.getByText("Set", { exact: true })).toHaveCount(2);
    expect(await signing.inputValue() === "").toBe(true);
    expect(await bot.inputValue() === "").toBe(true);
    await main.getByRole("button", { name: "Turn off" }).click();
    await expect(main.getByText("Off", { exact: true })).toBeVisible();
    await main.getByRole("button", { name: "Remove" }).click();
    const dialog = page.getByRole("dialog", { name: `Remove ${team}?` });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(main.getByRole("heading", { name: team })).toBeVisible();
    await main.getByRole("button", { name: "Remove" }).click();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
    expect(disclosed, "a credential appeared in a response or browser output").toBe(false);
  });
}
