import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("RAT-27: a person turns on two meeting flows and opens their cited private Doc from the bell", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,office,exchange,rtc,meet,recording,transcription,minutes,models,automation,notifications", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const session = async () => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal;
    await expect.poll(async () => (await session())?.user?.name === "Ada Lovelace" && Boolean((await session())?.workspace?.id)).toBe(true);
    const owner = await session();
    const capability = async (id: string, data: object) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { headers: { origin: server.origin }, data });
      return { body: await response.json(), status: response.status() };
    };
    await configureMinutes(capability, stub);
    const capture = async (name: string) => {
      const path = test.info().outputPath(name + ".png");
      await page.screenshot({ path });
      await test.info().attach(name, { path, contentType: "image/png" });
    };
    const measures: { name: string; card: number; action: number; switch: number }[] = [];
    for (const name of ["Draft minutes when my meeting transcript is ready", "Keep a private Doc of my meeting minutes"]) {
      await page.goto(server.origin + "/#/flows");
      const card = page.locator(".fl-template").filter({ has: page.getByRole("heading", { name, exact: true }) });
      await expect(card).toBeVisible();
      const use = card.getByRole("button", { name: "Use the template " + name });
      const cardBox = await card.boundingBox(), useBox = await use.boundingBox();
      if (!measures.length) await capture("meeting-artifact-templates-desktop");
      await use.click();
      const activation = page.getByRole("switch");
      await expect(activation).toHaveAttribute("aria-checked", "false");
      await activation.click();
      await expect(activation).toHaveAttribute("aria-checked", "true");
      const switchBox = await activation.boundingBox();
      expect(cardBox && useBox && switchBox).toBeTruthy();
      measures.push({ name, card: cardBox!.width, action: useBox!.height, switch: switchBox!.height });
    }
    const metrics = test.info().outputPath("meeting-artifact-controls.json");
    await writeFile(metrics, JSON.stringify(measures));
    await test.info().attach("meeting-artifact-controls", { path: metrics, contentType: "application/json" });

    const recording = await finishedRecording(db, server.data, owner.user.id, owner.workspace.id);
    const item = { kind: "decision", text: "Review the budget together", segments: ["mic-1:0"], due: null };
    const script = await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [item] }) }] } });
    expect(script.ok()).toBe(true);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + recording.id);
    await page.getByRole("button", { name: "Generate transcript" }).click();

    await page.goto(server.origin + "/#/flows");
    const bell = page.getByRole("button", { name: /^Notifications/ });
    await expect(bell).toHaveAccessibleName(/unread/, { timeout: 30_000 });
    await bell.click();
    const notice = page.getByRole("list", { name: "Notifications" }).getByRole("link", { name: /Your meeting minutes are ready/ });
    await expect(notice).toBeVisible();
    const href = await notice.getAttribute("href");
    expect(href).toMatch(/^\/#\/file\/[a-f0-9-]+$/);
    await capture("meeting-artifact-notification-desktop");
    await notice.click();
    await expect(page).toHaveURL(server.origin + href);
    await expect(page).toHaveTitle(/Meeting minutes/);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    const content = await capability("office.doc.read", { id: href!.split("/").at(-1) });
    expect(content.status).toBe(200);
    expect(String(content.body)).toContain(item.text);
    expect(String(content.body)).toContain("mic-1:0");
  } finally {
    await db.close();
    await server.stop();
    await stub.close();
  }
});
