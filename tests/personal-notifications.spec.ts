import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("the bell and full inbox follow the employee's renamed secretary and chosen face", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(`${CORE},files,drive,models,copilot,chat,notifications`, "embedded");
  const model = await startModelStub();
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      class DesktopNotice {
        static permission = "granted";
        constructor(title: string, options: NotificationOptions) {
          if (options.icon) void fetch(options.icon).then(response => response.text()).then(svg => {
            document.documentElement.dataset.noticeIcon = svg.includes("<svg") ? title : "";
          });
        }
      }
      Object.assign(window, { Notification: DesktopNotice });
    });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.status(), `${id}: ${await response.text()}`).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Test model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) await call("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]);
    const agent = await call("copilot.agent.get");
    const named = await call("copilot.agent.update", { name: "Juniper", face: { ...agent.face, shape: "book" }, expectedVersion: agent.version });
    await page.goto(server.origin + "/#/notifications");
    await expect(page.locator(".nt-bell button").first()).toBeVisible();
    // BP62 Part K.4 keeps non-P0 desktop notifications opt-in per kind; opt in to verify the personal agent's live SVG face icon on desktop.
    await call("notifications.attention.preferences.update", { desktopKinds: ["notifications.notice"] });
    await call("notifications.notification.test");
    const { calling } = await call("copilot.agent.conversation.get");
    await call("copilot.agent.call.configure", { expectedVersion: calling.version, enabled: false, onProposal: false, at: Date.now() + 1_500 });
    const row = page.locator(".nt-list").first().getByRole("listitem").filter({ hasText: "It is time for the callback you scheduled." });
    await expect(row.locator(".nt-meta")).toContainText("Juniper", { timeout: 30_000 });
    await expect(row.locator(".cp-face")).toHaveAttribute("data-seed", agent.id);
    await expect(row.locator(".cp-face")).toHaveAttribute("data-shape", "book");
    await expect(row.locator(".cp-face")).toHaveAttribute("data-state", "waiting");
    await expect(row.locator(".cp-face-still svg")).toBeVisible();
    const generic = page.getByRole("listitem").filter({ hasText: "Test notification" });
    await expect(generic.locator(".cp-face")).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-notice-icon", "Juniper");
    await call("copilot.agent.update", { name: "Clover", face: { ...named.face, shape: "bunny" }, expectedVersion: named.version });
    await expect(row.locator(".nt-meta")).toContainText("Clover");
    await expect(row.locator(".cp-face")).toHaveAttribute("data-shape", "bunny");
    await page.locator(".nt-bell button").first().click();
    const panel = page.locator(".nt-panel");
    const reminder = panel.getByRole("listitem").filter({ hasText: "It is time for the callback you scheduled." });
    await expect(reminder.locator(".nt-meta")).toContainText("Clover");
    await expect(reminder.locator(".cp-face")).toHaveAttribute("data-seed", agent.id);
    await expect(panel.getByRole("listitem").filter({ hasText: "Test notification" }).locator(".cp-face")).toHaveCount(0);
    await test.info().attach("personal-notification-bell.png", { body: await panel.screenshot(), contentType: "image/png" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect(reminder.locator(".cp-face-live canvas")).toBeVisible();
  } finally {
    await server.stop();
    await model.close();
  }
});
