import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import { configureSpeech, finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("a recording owner requests a private transcript and jumps to the recorded microphone on its timeline", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { id } = await finishedRecording(db, server.data, principal.user.id, principal.workspace.id);
    const capability = async (id: string, data: object) => {
      const res = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
      return { status: res.status(), body: await res.json() };
    };
    await configureSpeech(capability, stub);
    const response = { text: "A short meeting.", language: "en", duration: 0.12,
      segments: [{ type: "transcript.text.segment", id: "0", start: 0.01, end: 0.08, text: "A short meeting.", speaker: "private-provider-label" }] };
    expect((await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "whisper-1", responses: [{ transcript: response }] } })).ok()).toBe(true);
    // The fixture persisted the finished recorder output while setup was open. A fresh document reads the Drive catalog.
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    const panel = page.getByRole("region", { name: "Transcript" });
    await expect(panel.getByRole("button", { name: "Generate transcript" })).toBeVisible();
    const requests = async () => (await (await page.request.get(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string }[])
      .filter(entry => entry.path === "/v1/audio/transcriptions");
    expect(await requests()).toHaveLength(0);
    await panel.getByRole("button", { name: "Generate transcript" }).click();
    await expect(panel.getByText("Transcription complete")).toBeVisible();
    await expect(panel.getByText("Microphone room-mic")).toBeVisible();
    await expect(panel.getByText("Estimated voice 1")).toBeVisible();
    await expect(panel.getByText("private-provider-label")).toHaveCount(0);
    await expect(panel.getByText("A short meeting.")).toHaveAttribute("lang", "en");
    const downloaded = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Download subtitles" }).click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe("meeting-transcript.vtt");
    const vtt = await readFile((await file.path())!, "utf8");
    const cues = await page.evaluate(async text => {
      const video = document.createElement("video");
      const track = document.createElement("track");
      const url = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
      try {
        const loaded = new Promise<void>((resolve, reject) => { track.onload = () => resolve(); track.onerror = () => reject(new Error("Could not parse WebVTT")); });
        track.src = url;
        video.append(track);
        document.body.append(video);
        track.track.mode = "hidden";
        await loaded;
        return Array.from(track.track.cues ?? [], item => {
          const cue = item as VTTCue, content = cue.getCueAsHTML();
          return { id: cue.id, start: cue.startTime, end: cue.endTime, text: content.textContent, voice: content.querySelector("span")?.title };
        });
      } finally { video.remove(); URL.revokeObjectURL(url); }
    }, vtt);
    expect(cues).toEqual([{ id: "mic-1%3A0", start: 1.01, end: 1.08, text: "A short meeting.", voice: "Microphone room-mic" }]);
    const seek = panel.getByRole("button", { name: "0:01", exact: true });
    await seek.click();
    const player = page.getByLabel("Play the recording");
    await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);
    await page.reload();
    await expect(panel.getByText("A short meeting.")).toBeVisible();
    expect(await requests()).toHaveLength(1);
    const search = panel.getByRole("search", { name: "Find in transcript" });
    const query = search.getByRole("searchbox");
    const submit = search.getByRole("button", { name: "Search", exact: true });
    async function find(words: string) {
      await query.fill(words);
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/capabilities/transcription.transcript.search") && response.request().method() === "POST"),
        submit.click(),
      ]);
      expect(response.ok()).toBe(true);
    }
    await find("unheard");
    await expect(panel.getByText("No matching passages.")).toBeVisible();
    await expect(seek).toHaveCount(0);
    await find("SHORT");
    await expect(seek).toBeVisible();
    await expect(panel.getByText("A short meeting.")).toBeVisible();
    await seek.click();
    await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);
    await search.getByRole("button", { name: "Clear search" }).click();
    await panel.getByRole("button", { name: "Correct passage" }).click();
    await panel.getByLabel("Passage text").fill("Revised résumé.");
    await panel.getByRole("button", { name: "Save changes" }).click();
    await expect(panel.getByRole("button", { name: "Previous revision" })).toBeVisible();
    await expect(panel.getByText("Revised résumé.")).toHaveAttribute("lang", "en");
    await find("resume");
    await expect(panel.getByText("Revised résumé.")).toBeVisible();
    await panel.getByRole("button", { name: "Previous revision" }).click();
    await expect(query).toHaveValue("");
    await find("resume");
    await expect(panel.getByText("No matching passages.")).toBeVisible();
    await find("meeting");
    await expect(panel.getByText("A short meeting.")).toBeVisible();
    expect(await requests()).toHaveLength(1);

    const partial = await finishedRecording(db, server.data, principal.user.id, principal.workspace.id);
    const saved = await db.recordings.get(principal.workspace.id, partial.id);
    expect(saved).toBeDefined();
    const lost = { ...saved!.tracks[0], id: "lost-camera", source: "camera" as const, kind: "video" as const,
      object: undefined, segments: [], state: "failed" as const };
    expect(await db.recordings.atomically(store => store.put({ ...saved!, state: "partial", tracks: [...saved!.tracks, lost], revision: saved!.revision + 1 }, saved!.revision))).toBe(true);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + partial.id);
    await expect(page.getByText("Part of this recording was lost.", { exact: false })).toBeVisible();
    await panel.getByRole("button", { name: "Generate transcript" }).click();
    await expect(panel.getByText("A short meeting.", { exact: true })).toBeVisible();
    expect(await requests()).toHaveLength(2);

    const bounds = await panel.boundingBox();
    expect(bounds?.width).toBe(960);
    const screenshot = test.info().outputPath("recording-transcript-desktop.png");
    await panel.screenshot({ path: screenshot });
    await test.info().attach("recording-transcript-desktop", { path: screenshot, contentType: "image/png" });
  } finally { await db.close(); await stub.close(); await server.stop(); }
});
