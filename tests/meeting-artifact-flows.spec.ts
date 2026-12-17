import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("RAT-27: a person opens cited minutes and reviews their proposed calendar block from the bell", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,office,exchange,rtc,meet,recording,transcription,minutes,models,automation,notifications,calendar", "embedded");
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
    for (const name of ["Draft minutes when my meeting transcript is ready", "Keep a private Doc of my meeting minutes", "Review calendar time for my meeting actions"]) {
      await page.goto(server.origin + "/#/flows");
      const card = page.locator(".fl-template").filter({ has: page.getByRole("heading", { name, exact: true }) });
      await expect(card).toBeVisible();
      const use = card.getByRole("button", { name: "Use template " + name });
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

    const recording = await finishedRecording(db, server.blobs, owner.user.id, owner.workspace.id);
    const day = "2036-03-20", spoken = "Review the budget together on " + day;
    const speech = await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "whisper-1", responses: [{ transcript: {
      task: "transcribe", text: spoken, language: "en", duration: 0.12,
      segments: [{ id: 0, start: 0.01, end: 0.08, text: spoken, tokens: [1], seek: 0, temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }],
    } }] } });
    expect(speech.ok()).toBe(true);
    const item = { kind: "action", text: spoken, segments: ["mic-1:0"], due: { phrase: day, segmentId: "mic-1:0" } };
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
    const opened = page.waitForEvent("popup");
    await notice.click();
    const minutes = await opened;
    await expect(minutes).toHaveURL(server.origin + href);
    await expect(minutes).toHaveTitle(/Meeting minutes/);
    await expect(minutes.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await minutes.close();
    await expect(page).toHaveURL(server.origin + "/#/flows");
    const content = await capability("office.doc.read", { id: href!.split("/").at(-1) });
    expect(content.status).toBe(200);
    expect(String(content.body)).toContain(item.text);
    expect(String(content.body)).toContain("mic-1:0");
    await page.goto(server.origin + "/#/flows");
    await bell.click();
    await page.getByRole("list", { name: "Notifications" }).getByRole("link", { name: /Your personal flow is waiting for your review/ }).click();
    const pending = page.getByRole("region", { name: "Waiting for your approval" }).getByRole("listitem").filter({ hasText: spoken });
    await expect(pending).toContainText("09:00");
    const events = async () => (await capability("calendar.event.list", { from: day + "T00:00:00.000Z", to: "2036-03-21T00:00:00.000Z" })).body.occurrences;
    expect(await events()).toHaveLength(0);
    await capture("meeting-followup-calendar-review");
    await pending.getByRole("button", { name: "Approve", exact: true }).click();
    await expect.poll(async () => (await events()).length).toBe(1);
    const booked = (await capability("calendar.event.get", { event: (await events())[0].event })).body;
    expect(booked.attendees).toEqual([]);
    expect(booked.visibility).toBe("private");
    expect(booked.description).toBe(spoken);
  } finally {
    await db.close();
    await server.stop();
    await stub.close();
  }
});
