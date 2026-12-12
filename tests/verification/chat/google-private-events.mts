import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { space, testCredentials } from "../../../connectors/google-chat/fixtures.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { startGateway } from "../../../platform/server-core/src/cluster/gateway.ts";
import { issueCertificate, makeAuthority, makeNodeKeys } from "../../../platform/server-core/src/cluster/x509.ts";
import { EVENTS, type Events } from "../../../platform/server-core/src/events/bus.ts";
import type { ServerModule } from "../../../platform/server-core/src/module.ts";
import { TASKS, type Tasks } from "../../../platform/server-core/src/tasks/queue.ts";
import { googleSpaceStand, sourceScopes } from "../../../apps/api/src/chat-google-space.testing.ts";
import { homeserver, MATRIX_KEY } from "../../../apps/api/src/chat-matrix.testing.ts";
import { installed } from "../../../apps/api/src/modules.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

// Run with the built client, Chromium and the existing Matrix and Google DI fixtures.
for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": Google source consent, access check, space pairing and selected Flow on the real pages", { timeout: 120_000 }, async t => {
    const remote = googleSpaceStand(), matrix = await homeserver(t);
    const keys = makeNodeKeys(), cert = issueCertificate(makeAuthority("google-event-browser"), { node: "localhost", publicKey: keys.publicKey, names: ["127.0.0.1"] });
    let address = "", events!: Events, tasks!: Tasks;
    const gateway = await startGateway({ tls: { bundle: Buffer.from(cert.certificate + keys.privateKey) },
      routes: async () => { const node = { name: "local", node: "local", address }; return { api: [node], collab: [node] }; } });
    const origin = "https://127.0.0.1:" + await gateway.listen(0, "127.0.0.1");
    t.after(() => gateway.close(0));
    const probe: ServerModule = { manifest: { id: "googlebrowserfixture", version: "1", testing: true, platform: 1, requires: [EVENTS, TASKS] },
      start(_, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; } };
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_URL: origin, WORKSPACE_WEB_ROOT: resolve(process.env.WORKSPACE_WEB_ROOT ?? "dist"),
      WORKSPACE_MODULES: "organization,authorization,admin,region,localization,files,drive,automation,chat,googlechat,googlebrowserfixture",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
    [...installed, probe], { outsideTransport: remote.transport }).finally(() => { if (pg) t.after(pg.stop); });
    address = new URL(await app.server.app.listen({ port: 0, host: "127.0.0.1" })).host;
    await gateway.reload();
    const admin = await app.person("grace", "owner", "default", 300_000);
    await app.database.accounts.addAdministrator("grace@example.com", Date.now());
    await app.database.accounts.claimAdministrator("grace@example.com", "grace");
    async function call(id: string, data: object) {
      const answer = await app.capability(id, data, admin); assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body)); return answer.body;
    }
    const id = (await call("identity.platform.installation.create", { platform: "googlechat", appName: "Google design" })).installation.id;
    await call("identity.platform.installation.update", { id, credentials: testCredentials, state: "on" });
    const captures = process.env.WORKSPACE_CAPTURE_DIR;
    if (captures) await mkdir(captures, { recursive: true });
    const browser = await chromium.launch({ channel: "chromium", args: ["--disable-dev-shm-usage"] });
    try {
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1450, height: 940 }, ignoreHTTPSErrors: true });
      await context.addCookies([{ name: "__Host-ow_session", value: admin.cookie.split("=")[1]!, url: origin, secure: true }]);
      const page = await context.newPage(), route = origin + "/#/admin/p/identity.platforms/";
      await page.goto(route + id);
      const opt = page.getByRole("checkbox", { name: /Receive messages from paired private Google Chat/ });
      await expect(opt).not.toBeChecked();
      const updated = page.waitForResponse(response => response.url().endsWith("/identity.platform.installation.update"));
      await opt.click(); assert.equal((await updated).status(), 200); await expect(opt).toBeChecked();
      const manifest = page.locator('code[aria-label="App manifest"]');
      for (const scope of sourceScopes) await expect(manifest).toContainText(scope);
      await page.goto(route + "targets/new/app");
      await page.getByLabel("Conversation link").fill("https://chat.google.com/room/" + space.slice(7));
      await page.locator("#target-app").getByRole("button", { name: "Add", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Private space event source" })).toBeVisible();
      const check = page.getByRole("button", { name: "Check read access" });
      await expect(page.getByText(/Google requires its space-management permission/)).toBeVisible();
      await expect(page.getByText("Requires space pairing", { exact: true })).toBeVisible();
      remote.approve(false); await check.click(); await expect(page.getByText(/The app lacks a permission/)).toBeVisible();
      remote.approve(true); await check.click(); await expect(page.getByText(/The app can read this private space and its events/)).toBeVisible();
      if (captures) {
        await page.screenshot({ path: join(captures, engine + "-google-source.png") });
        const bounds = await check.boundingBox();
        assert.ok(bounds && bounds.width > 40 && bounds.height >= 32);
        t.diagnostic("Read-access button at 1450 × 940 CSS pixels: " + JSON.stringify(bounds));
      }
      const room = await call("chat.conversation.create", { kind: "space", name: "Design decisions", people: [] });
      await page.goto(origin + "/#/chat/c/" + room.id);
      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Space settings" }).click();
      await page.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
      const rules = page.getByRole("dialog", { name: "Automatic forwarding" });
      await rules.getByRole("combobox", { name: "Forward new messages to" }).fill("Google design group");
      await rules.getByRole("option").filter({ hasText: "Google design group" }).click();
      await rules.getByRole("checkbox", { name: /Also receive new text/ }).check();
      await rules.getByRole("button", { name: "Enable forwarding" }).click();
      await expect(rules.getByText(/New posts from the paired private conversation/)).toBeVisible();
      const inbox = (await call("chat.conversation.self", {})).id;
      const flow = await call("automation.flow.create", { definition: {
        document: { dsl: "1.0.0", name: "google-reviews", namespace: "default", version: "1.0.0" },
        schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id } } } } },
        do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: inbox, text: "The design review is ready." } } }],
      } });
      await page.goto(origin + "/#/flows/f/" + flow.id);
      await page.locator(".fl-starter .fl-card").click();
      const sender = page.getByLabel("Sent by", { exact: true });
      const option = sender.getByRole("option", { name: /Google design group/i });
      await expect(option).toHaveCount(1);
      await sender.selectOption((await option.getAttribute("value"))!); await page.getByLabel("Message contains").fill("final design");
      await expect.poll(async () => (await call("automation.flow.get", { id: flow.id })).definition.document.metadata?.chatMessage?.contains).toBe("final design");
      if (captures) await page.screenshot({ path: join(captures, engine + "-google-flow.png") });
      await call("automation.flow.turnon", { id: flow.id, revision: (await call("automation.flow.get", { id: flow.id })).draftRevision });
      remote.add("root", "The final design is ready to review.", Date.now());
      for (let i = 0; i < 8; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
      await page.goto(origin + "/#/chat/c/" + room.id);
      const post = page.getByRole("log", { name: "Messages", exact: true }).getByRole("article").filter({ hasText: "The final design is ready to review." });
      await expect(post.getByText("Grace Lin (Google Chat)", { exact: true })).toBeVisible();
      if (captures) await page.screenshot({ path: join(captures, engine + "-google-message.png") });
      await page.goto(origin + "/#/chat/c/" + inbox);
      await expect(page.getByRole("log", { name: "Messages", exact: true }).getByText("The design review is ready.", { exact: true })).toBeVisible();
      assert.equal(remote.writes.length, 0);
    } finally { await browser.close(); }
  });
}
