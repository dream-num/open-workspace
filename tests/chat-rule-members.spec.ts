import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test("BRG-031: inspect the members behind a saved app destination from its space settings", async ({ page }, info) => {
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(CORE + ",chat", "off", { WORKSPACE_TESTING: "1", WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key })
    .catch(async error => { await matrix.close(); throw error; });
  async function call(id: string, input: object) {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + " " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  }
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const created = await call("identity.platform.installation.create", { platform: "test-chat", installation: "channel-team", appName: "Fixture bot" });
    const installation = created.installation.id;
    await call("identity.platform.installation.update", { id: installation, credentials: { signingSecret: "fixture-signing", botToken: "fixture-token" } });
    const channel = await call("identity.platform.target.create", { platform: "test-chat", connection: "app", installation, conversationId: "fixture-orders" });
    const room = await call("chat.conversation.create", { kind: "space", name: "Sales", people: [] });
    await call("chat.forwardrule.create", { conversation: room.id, recipient: { kind: "target", id: channel.id }, operation: "inspect-people" });
    const reads: string[] = [];
    page.on("request", req => { if (req.url().endsWith("/chat.forwardrule.members")) reads.push(req.url()); });
    await page.goto(server.origin + "/#/chat/c/" + room.id);
    await page.getByRole("button", { name: /Forwarding to .*Orders/ }).click();
    const dialog = page.getByRole("dialog", { name: "Automatic forwarding" });
    const firstPage = dialog.getByRole("button", { name: /Show members of .*Orders/ });
    await expect(firstPage).toBeVisible();
    expect(reads).toHaveLength(0);
    await firstPage.focus();
    await firstPage.press("Enter");
    const more = dialog.getByRole("button", { name: /Show more members of .*Orders/ });
    await expect(more).toBeVisible();
    const box = await more.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(36);
    await more.click();
    await expect(dialog).toContainText("Ada, Grace");
    expect(reads).toHaveLength(2);
    await info.attach("Forwarding destination members", { body: await dialog.screenshot(), contentType: "image/png" });
    await info.attach("Destination control bounds", { body: JSON.stringify(box), contentType: "application/json" });
  } finally {
    try { await server.stop(); } finally { await matrix.close(); }
  }
});
