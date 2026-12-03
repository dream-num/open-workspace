import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";

test("the recording and transcript follow each other through video, microphone and a cut in the presentation", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models");
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const workspace: string = principal.workspace.id, owner: string = principal.user.id;
    const audio = await readFile(new URL("./support/weekly-report-meeting.ogg", import.meta.url));
    // Eight seconds of still presentation in a seekable VP8 WebM, like the objects delivered by the native recorder.
    const video = await readFile(new URL("./support/meeting-replay-screen.webm", import.meta.url));
    const { id } = await finishedRecording(db, server.blobs, owner, workspace, { audio, durationMs: 8210 });
    const saved = (await db.recordings.get(workspace, id))!;
    const key = randomUUID(), digest = createHash("sha256").update(video).digest("hex");
    const writer = await server.blobs.area("recording").begin(key);
    await writer.write([video], { final: true });
    await writer.commit({ size: video.length, sha256: digest });
    const part = (index: number, startMs: number, endMs: number, object?: string) => ({ index, startMs, endMs, state: "valid" as const, object });
    const mic = { ...saved.tracks[0], offsetMs: 11000, endMs: 19210, segments: [part(0, 11000, 19210)] };
    const early = { ...mic, id: "mic-earlier", endpoint: "presenter", object: "intro.ogg", offsetMs: 1200, endMs: 9410, segments: [part(0, 1200, 9410, "intro.ogg")] };
    const guest = { ...mic, id: "guest-mic", endpoint: "guest", object: "guest.ogg", offsetMs: 12000, endMs: 20210, segments: [part(0, 12000, 20210, "guest.ogg")] };
    const screen = { ...mic, id: "screen", source: "screen" as const, kind: "video" as const, object: "slides.webm", offsetMs: 2000, endMs: 16000,
      segments: [part(0, 2000, 6000), part(1, 12000, 16000)], gaps: [{ startMs: 6000, endMs: 12000 }] };
    const camera = { ...screen, id: "camera", source: "camera" as const, object: "camera.webm", offsetMs: 11500, endMs: 19500,
      segments: [part(0, 11500, 19500)], gaps: [] };
    const recording = { ...saved, revision: saved.revision + 1, mode: "tracks" as const, title: "Release schedule review", durationMs: 20210,
      tracks: [screen, camera, mic, early, guest], objects: [screen, camera].map(track => ({ key, track: track.id, name: track.object, mediaType: "video/webm",
        size: video.length, durationMs: 8000, sha256: digest })) };
    expect(await db.recordings.atomically(store => store.put({ ...recording, objects: [...recording.objects, saved.objects[0],
      ...[early, guest].map(track => ({ ...saved.objects[0], track: track.id, name: track.object }))] }, saved.revision))).toBe(true);
    const p = (track: typeof mic | typeof guest, startMs: number, endMs: number, text: string, sourceSegment?: number): TranscriptSegment =>
      ({ segmentId: track.id + ":" + startMs, startMs, endMs, text, sourceTrack: track.id, sourceSegment, speaker: { endpointId: track.endpoint }, language: "en" });
    const first = p(early, 2600, 3600, "The design review is ready.", 0), gap = p(early, 8000, 8650, "We need a reviewer for the draft.", 0);
    const date = p(mic, 12200, 13500, "Keep the revised launch date."), reply = p(guest, 12350, 12800, "I can send the update.", 0);
    const later = Array.from({ length: 8 }, (_, i) => p(mic, 15800 + i * 410, 16100 + i * 410, "Review item " + (i + 1) + "."));
    expect(await db.transcripts.add({ workspace, owner, id: "review-transcript", task: "review-transcript", call: recording.call,
      recordingRef: { workspace, type: "recording.recording", id }, sourceRevision: recording.revision, state: "ready", language: "en",
      revision: 1, originalRevision: 1, completedTracks: [mic.id, early.id, guest.id], segments: [first, gap, date, reply, ...later] })).toBe(true);

    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    const panel = page.getByRole("region", { name: "Transcript" });
    await expect(panel.getByText(date.text, { exact: true })).toBeVisible();
    const select = page.getByRole("combobox", { name: "Recording track" }), media = page.getByLabel("Play the recording");
    const row = (text: string) => panel.getByRole("listitem").filter({ hasText: text });
    async function seek(seconds: number) {
      await expect.poll(() => media.evaluate((el: HTMLMediaElement) => el.readyState)).toBeGreaterThan(0);
      await media.evaluate((el: HTMLMediaElement, time) => { el.pause(); el.currentTime = time; }, seconds);
      await expect.poll(() => media.evaluate((el: HTMLMediaElement) => !el.seeking && el.readyState >= 2)).toBe(true);
      await expect.poll(() => media.evaluate((el: HTMLMediaElement) => Math.round(el.currentTime * 1000))).toBe(Math.round(seconds * 1000));
    }
    await select.selectOption(screen.object);
    await seek(4.55);
    // The native media element dispatches the same seeking/timeupdate events as the playback controls.
    await expect(row(date.text)).toHaveAttribute("data-current", "true");
    await expect(row(reply.text)).toHaveAttribute("data-current", "true");
    await expect(panel.getByText("2 simultaneous passages")).toBeVisible();
    await expect(page.getByText("Meeting time 0:12", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("presentation-and-transcript.png") });

    await seek(0);
    await media.hover();
    const playerBox = (await media.boundingBox())!;
    // Click the actual Chromium scrubber at five seconds of this eight-second file.
    await media.click({ position: { x: 16 + (playerBox.width - 32) * 0.625, y: playerBox.height - 22 } });
    await expect(row(date.text)).toHaveAttribute("aria-current", "time");
    await expect(media).toBeFocused();
    await row(date.text).getByRole("button", { name: date.text }).click();
    await expect(select).toHaveValue(screen.object);
    await expect.poll(() => media.evaluate((el: HTMLMediaElement) => !el.paused && el.currentTime >= 4.19 && el.currentTime < 5.5)).toBe(true);

    await select.selectOption(camera.object);
    await row(reply.text).getByRole("button", { name: reply.text }).click();
    await expect(select).toHaveValue(camera.object);
    await expect.poll(() => media.evaluate((el: HTMLMediaElement) => !el.paused && el.currentTime >= 0.849 && el.currentTime < 1.5)).toBe(true);
    await row(reply.text).getByRole("button", { name: "Listen to original microphone" }).click();
    await expect(select).toHaveValue(guest.object);
    await seek(0.5);
    await expect(row(reply.text)).toHaveAttribute("aria-current", "time");
    await expect(row(date.text)).not.toHaveAttribute("data-current", "true");

    await select.selectOption(screen.object);
    await seek(2.9);
    await expect(panel.getByText("No transcript passage at the playhead")).toBeVisible();
    await row(gap.text).getByRole("button", { name: gap.text }).click();
    await expect(select).toHaveValue(early.object);
    await expect.poll(() => media.evaluate((el: HTMLMediaElement) => el.currentTime)).toBeGreaterThanOrEqual(6.79);

    const follow = panel.getByRole("checkbox", { name: "Follow playback" }), list = panel.getByRole("list");
    await list.hover();
    await page.mouse.wheel(0, 600);
    await expect(follow).not.toBeChecked();
    await select.selectOption(mic.object!);
    await seek(6.1);
    const top = await list.evaluate(el => el.scrollTop);
    await seek(1.6);
    await expect(row(date.text)).toHaveAttribute("aria-current", "time");
    expect(await list.evaluate(el => el.scrollTop)).toBe(top);
    await follow.check();
    await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeLessThan(top);
  } finally { await db.close(); await server.stop(); }
});
