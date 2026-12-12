import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { rsc, rscLink } from "../../../apps/api/src/testing-teams-channel.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { startGateway } from "../../../platform/server-core/src/cluster/gateway.ts";
import { issueCertificate, makeAuthority, makeNodeKeys } from "../../../platform/server-core/src/cluster/x509.ts";
import { EVENTS, type Events } from "../../../platform/server-core/src/events/bus.ts";
import type { ServerModule } from "../../../platform/server-core/src/module.ts";
import { TASKS, type Tasks } from "../../../platform/server-core/src/tasks/queue.ts";
import { teamsWriteFixture } from "../../../apps/api/src/testing-teams-writes.ts";
import { homeserver, MATRIX_KEY } from "../../../apps/api/src/chat-matrix.testing.ts";
import { installed } from "../../../apps/api/src/modules.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

// Run with the built client, Chromium and the existing Matrix and Teams DI fixtures.
for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": an administrator verifies one Teams Bot post and a space manager opts into two-way delivery on the real pages", { timeout: 120_000 }, async t => {
    const remote = teamsWriteFixture(), matrix = await homeserver(t);
    const keys = makeNodeKeys(), cert = issueCertificate(makeAuthority("teams-write-browser"), { node: "localhost", publicKey: keys.publicKey, names: ["127.0.0.1"] });
    let address = "", events!: Events, tasks!: Tasks;
    const gateway = await startGateway({ tls: { bundle: Buffer.from(cert.certificate + keys.privateKey) },
      routes: async () => { const node = { name: "local", node: "local", address }; return { api: [node], collab: [node] }; } });
    const origin = "https://127.0.0.1:" + await gateway.listen(0, "127.0.0.1");
    t.after(() => gateway.close(0));
    const probe: ServerModule = { manifest: { id: "teamswritebrowser", version: "1", platform: 1, requires: [EVENTS, TASKS] },
      start(_, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; } };
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_WORKER: "off", WORKSPACE_URL: origin, WORKSPACE_WEB_ROOT: resolve(process.env.WORKSPACE_WEB_ROOT ?? "dist"),
      WORKSPACE_MODULES: "organization,authorization,admin,region,localization,files,drive,automation,chat,teams,teamswritebrowser",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
    [...installed, probe], { outsideTransport: remote.transport }).finally(() => { if (pg) t.after(pg.stop); });
    address = new URL(await app.server.app.listen({ port: 0, host: "127.0.0.1" })).host;
    await gateway.reload();
    const admin = await app.person("grace", "owner", "default", 300_000);
    await app.database.accounts.addAdministrator("grace@example.com", Date.now());
    await app.database.accounts.claimAdministrator("grace@example.com", "grace");
    const manager = await app.person("mira", "member", "default", 300_000);
    async function call(id: string, data: object, as = admin) {
      const answer = await app.capability(id, data, as); assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body)); return answer.body;
    }
    const id = (await call("identity.platform.installation.create", { platform: "teams", appName: "Company bot" })).installation.id;
    await call("identity.platform.installation.update", { id, credentials: { appId: rsc.app, appSecret: rsc.secret, tenantId: rsc.tenant }, privateChannelMessages: true, state: "on" });
    const captures = process.env.WORKSPACE_CAPTURE_DIR;
    if (captures) await mkdir(captures, { recursive: true });
    const browser = await chromium.launch({ channel: "chromium", args: ["--disable-dev-shm-usage"] });
    try {
      const context = await browser.newContext({ locale: "en-US", viewport: { width: 1450, height: 940 }, ignoreHTTPSErrors: true });
      await context.addCookies([{ name: "__Host-ow_session", value: admin.cookie.split("=")[1]!, url: origin, secure: true }]);
      const page = await context.newPage(), route = origin + "/#/admin/p/identity.platforms/";
      await page.goto(route + id);
      await page.goto(route + "targets/new/app");
      await page.getByLabel("Conversation link").fill(rscLink);
      await page.locator("#target-app").getByRole("button", { name: "Add", exact: true }).click();
      const writes = page.locator("section.ad-card").filter({ has: page.getByRole("heading", { name: "Sending to this private channel" }) });
      await writes.getByRole("button", { name: "Set up Bot sending" }).click();
      const challenge = writes.locator("code"); await expect(challenge).toContainText("OWS pair ");
      const refresh = writes.getByRole("button", { name: "Check for the Bot activity" });
      await refresh.click(); await expect(refresh).toBeEnabled(); assert.equal(remote.writes.length, 0);
      const d = remote.challenge((await challenge.textContent())!, Date.now());
      const received = await app.call("POST", "/workspace-api/chat-platforms/teams/" + rsc.app + "/events", d.rawBody,
        { "content-type": "application/json", ...d.headers as Record<string, string> });
      assert.equal(received.status, 200);
      await page.reload();
      await expect(writes.getByText(/A Bot activity arrived/)).toBeVisible();
      remote.modes.hideReceipts = true; remote.modes.loseNext = true;
      await writes.getByRole("button", { name: "Send test and enable" }).click();
      await expect(writes.getByText(/The test was attempted/)).toBeVisible();
      await writes.getByRole("button", { name: "Check receipt" }).click(); assert.equal(remote.writes.length, 1);
      if (captures) {
        await page.screenshot({ path: join(captures, engine + "-teams-receipt.png") });
        t.diagnostic("Receipt card at 1450 × 940 CSS pixels " + JSON.stringify(await writes.boundingBox()));
      }
      remote.modes.hideReceipts = false;
      await writes.getByRole("button", { name: "Check receipt" }).click();
      await expect(writes.getByText(/test post was verified/)).toBeVisible();
      assert.equal(remote.writes.length, 1);
      const room = await call("chat.conversation.create", { kind: "space", name: "Joint design review", people: [] }, manager);
      await context.clearCookies();
      await context.addCookies([{ name: "__Host-ow_session", value: manager.cookie.split("=")[1]!, url: origin, secure: true }]);
      await page.goto("about:blank");
      await page.goto(origin + "/#/chat/c/" + room.id);
      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Space settings" }).click();
      await page.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
      const rules = page.getByRole("dialog", { name: "Automatic forwarding" });
      await rules.getByRole("combobox", { name: "Forward new messages to" }).fill("RSC review board");
      await rules.getByRole("option").filter({ hasText: "RSC review board" }).click();
      await rules.getByRole("checkbox", { name: /Bring new text/ }).check();
      const sending = rules.getByRole("checkbox", { name: /Also send new text and replies.*RSC review board/ });
      await expect(sending).not.toBeChecked(); await sending.check();
      await rules.getByRole("button", { name: "Enable forwarding" }).click();
      await expect(rules.getByText(/Two-way text between Joint design review/)).toBeVisible();
      if (captures) {
        await page.screenshot({ path: join(captures, engine + "-teams-paired-rule.png") });
        t.diagnostic("Two-way rule dialog at 1450 × 940 CSS pixels " + JSON.stringify(await rules.boundingBox()));
      }
      await call("chat.message.send", { conversation: room.id, text: "Share this release decision with Teams." }, manager);
      for (let i = 0; i < 9; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
      assert.equal(remote.writes.filter(write => write.text?.startsWith("Share this release decision")).length, 1);
    } finally { await browser.close(); }
  });
}
