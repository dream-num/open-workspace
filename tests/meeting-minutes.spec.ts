import { test, expect } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("a meeting organizer requests minutes, plays their original evidence and reopens the saved draft", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,minutes,models", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { id } = await finishedRecording(db, server.data, principal.user.id, principal.workspace.id);
    await configureMinutes(async (name, data) => {
      const result = await page.request.post(server.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: server.origin } });
      return { body: await result.json(), status: result.status() };
    }, stub);
    const fixture = `http://127.0.0.1:${stub.port}/stub/`;
    const notes = { items: [{ kind: "topic", text: "Meeting opened", segments: ["mic-1:0"] }] };
    expect((await page.request.post(fixture + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify(notes) }] } })).ok()).toBeTruthy();
    const generations = async () => (await (await page.request.get(fixture + "requests")).json() as { path: string }[]).filter(entry => entry.path === "/v1/chat/completions").length;
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    await page.getByRole("button", { name: "Generate transcript" }).click();
    const panel = page.getByRole("region", { name: "Meeting minutes" });
    const generate = panel.getByRole("button", { name: "Generate meeting minutes" });
    await expect(generate).toBeVisible();
    expect(await generations()).toBe(0);
    await generate.click();
    await expect(panel.getByText("Meeting minutes ready")).toBeVisible();
    await expect(panel.getByText("Meeting opened")).toBeVisible();
    await panel.getByRole("button", { name: "0:01", exact: true }).click();
    await expect.poll(() => page.getByLabel("Play the recording").evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);
    await page.reload();
    await expect(panel.getByText("Meeting opened")).toBeVisible();
    expect(await generations()).toBe(1);
    expect((await panel.boundingBox())?.width).toBe(960);
    const image = test.info().outputPath("meeting-minutes-desktop.png");
    await panel.screenshot({ path: image });
    await test.info().attach("meeting-minutes-desktop", { path: image, contentType: "image/png" });
  } finally { await db.close(); await stub.close(); await server.stop(); }
});
