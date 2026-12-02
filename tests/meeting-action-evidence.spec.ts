import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";
import { weeklyReportMeeting as sample } from "./support/weekly-report-meeting.ts";

for (const database of ["sqlite", "postgres"]) test(database + ": two people share a microphone and the organizer checks the weekly report and the omitted discussion against its audio", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,minutes,models", "embedded", { WORKSPACE_DATABASE: database });
  expect(Boolean(server.databaseUrl)).toBe(database === "postgres");
  const models = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  const call = async (name: string, data: object) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: server.origin } });
    expect(response.ok(), name + ": " + await response.text()).toBe(true);
    return { status: response.status(), body: await response.json() };
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeHidden();
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    const principal = async () => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal;
    await expect.poll(async () => (await principal())?.workspace?.id).toBe("default");
    const { user, workspace } = await principal();
    await db.accounts.putUser({ id: "bob", name: "Bob", email: "bob@example.test" }, sample.startedAt, true);
    await db.organization.putMember(workspace.id, "bob", "member", "active", user.id, sample.startedAt);
    const { meeting } = (await call("meet.meeting.create", {
      title: "Weekly report review", start: sample.startedAt, end: sample.startedAt + 3_600_000, invitees: ["bob"],
    })).body;
    const { id, digest } = await finishedRecording(db, server.blobs, user.id, workspace.id, { audio: await readFile(sample.audio), durationMs: sample.durationMs });
    await db.recordings.atomically(async store => {
      const recording = (await store.get(workspace.id, id))!;
      expect(await store.put({ ...recording, origin: { type: "meet.meeting", id: meeting.id }, startedAt: sample.startedAt,
        endedAt: sample.startedAt + recording.durationMs!, originTimeZone: sample.timeZone, revision: recording.revision + 1 }, recording.revision)).toBe(true);
    });
    await configureMinutes(call, models);
    const stub = `http://127.0.0.1:${models.port}/stub/`;
    const script = (model: string, response: object) => page.request.post(stub + "script", { data: { model, responses: [response] } });
    expect((await script("whisper-1", { transcript: { language: "en", duration: sample.durationMs / 1000,
      text: sample.segments.map(s => s.text).join(" "), segments: sample.segments } })).ok()).toBe(true);
    expect((await script("gpt-4.1", { text: JSON.stringify(sample.minutes) })).ok()).toBe(true);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    await page.getByRole("button", { name: "Generate transcript" }).click();
    const transcript = page.getByRole("region", { name: "Transcript" });
    const report = transcript.getByRole("listitem").filter({ hasText: sample.segments[0].text });
    await expect(report.getByText("Confirmed speaker")).toHaveCount(0);
    await report.getByRole("button", { name: "Correct passage" }).click();
    await transcript.getByRole("combobox", { name: "Choose speaker" }).fill("Bob");
    await transcript.getByRole("option", { name: /Bob/ }).click();
    await transcript.getByRole("button", { name: "Save changes" }).click();
    await expect(report.getByText("Confirmed speaker")).toContainText("Bob");
    await expect(report.getByText("Microphone room-mic")).toBeVisible();
    await transcript.getByRole("button", { name: "Previous revision" }).click();
    await expect(transcript.getByText("Original transcript")).toBeVisible();
    await expect(report.getByText("Confirmed speaker")).toHaveCount(0);
    await transcript.getByRole("button", { name: "Next revision" }).click();
    await expect(report.getByText("Confirmed speaker")).toContainText("Bob");

    const minutes = page.getByRole("region", { name: "Meeting minutes" });
    await minutes.getByRole("button", { name: "Generate meeting minutes" }).click();
    const action = (i: number) => minutes.getByRole("listitem").filter({ has: page.getByText(sample.minutes.items[i].text, { exact: true }) });
    await expect(action(0).locator("time")).toHaveAttribute("datetime", "2026-12-04");
    await expect(action(1).getByText("Owner to be confirmed.")).toBeVisible();
    const uncited = minutes.locator("details");
    await uncited.locator("summary").filter({ hasText: "Uncited transcript passages (1)" }).click();
    await expect(uncited.getByText(sample.segments[2].text, { exact: true })).toBeVisible();
    const seek = page.evaluate(() => new Promise<number>(resolve => document.addEventListener("seeking",
      event => resolve((event.target as HTMLMediaElement).currentTime), { once: true, capture: true })));
    await uncited.getByRole("button", { name: "0:06", exact: true }).click();
    expect(await seek).toBeCloseTo(sample.segments[2].start, 2);
    const player = page.getByLabel("Play the recording");
    await expect(player).toHaveAttribute("src", new RegExp(id + "/objects/microphone\\.ogg$"));
    await expect.poll(() => player.evaluate((audio: HTMLMediaElement) => audio.currentTime)).toBeGreaterThan(sample.segments[2].start);
    const calls = await (await page.request.get(stub + "requests")).json() as { path: string; digest?: string }[];
    expect(calls.filter(request => request.path === "/v1/audio/transcriptions").map(request => request.digest)).toEqual([digest]);
    await test.info().attach("weekly-report-evidence", { body: await minutes.screenshot(), contentType: "image/png" });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await uncited.locator("summary").filter({ hasText: "Uncited transcript passages (1)" }).click();
    await expect(uncited.getByText(sample.segments[2].text, { exact: true })).toBeVisible();
    const box = await minutes.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await player.evaluate((audio: HTMLMediaElement) => { audio.pause(); audio.currentTime = 0; });
    await uncited.getByRole("button", { name: "0:06", exact: true }).click();
    await expect.poll(() => player.evaluate((audio: HTMLMediaElement) => audio.currentTime)).toBeGreaterThanOrEqual(sample.segments[2].start);
    await action(1).getByRole("button", { name: "Choose an owner" }).click();
    await minutes.getByLabel("Point text").fill("Prepare the revised staffing forecast.");
    await minutes.getByRole("button", { name: "Save changes" }).click();
    await page.reload();
    const revised = minutes.getByRole("listitem").filter({ hasText: "Prepare the revised staffing forecast." });
    await expect(revised.getByText("Edited", { exact: true })).toBeVisible();
    await expect(revised.getByText("Owner to be confirmed.")).toBeVisible();
    const revisedSeek = page.evaluate(() => new Promise<number>(resolve => document.addEventListener("seeking",
      event => resolve((event.target as HTMLMediaElement).currentTime), { once: true, capture: true })));
    await revised.getByRole("button", { name: "0:04", exact: true }).click();
    expect(await revisedSeek).toBeCloseTo(sample.segments[1].start, 2);
    await expect(player).toHaveAttribute("src", new RegExp(id + "/objects/microphone\\.ogg$"));
    await test.info().attach("weekly-report-evidence-390", { body: await minutes.screenshot(), contentType: "image/png" });
  } finally {
    await db.close();
    await models.close();
    await server.stop();
  }
});
