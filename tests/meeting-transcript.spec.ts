import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { test, expect, type Route } from "@playwright/test";
import { configureSpeech, finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { passageAnchorHref } from "../platform/core/src/anchors.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

test("a recording owner requests a private transcript and jumps to the recorded microphone on its timeline", async ({ page }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models,knowledge", "embedded",
    { WORKSPACE_RECORDING_URL: "http://127.0.0.1:1/", WORKSPACE_RECORDING_SECRET: randomBytes(32).toString("hex") });
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { id } = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
    // The recording API qualification fills all fifty places. Reopen its durable refusal in the ordinary reader.
    await db.recordings.atomically(async store => {
      const source = (await store.get(principal.workspace.id, id))!;
      expect(await store.put({ ...source, transcription: "queue_full", revision: source.revision + 1 }, source.revision)).toBe(true);
    });
    const capability = async (id: string, data: object) => {
      const res = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
      return { status: res.status(), body: await res.json() };
    };
    await configureSpeech(capability, stub);
    const response = { text: "A short meeting.", language: "en", duration: 0.12,
      segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: "A short meeting.", speaker: "private-provider-label", marks: ["overlap", "uncertainSpeaker"],
        tokens: [17], temperature: 0, avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }] };
    expect((await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "whisper-1", responses: [{ transcript: response }] } })).ok()).toBe(true);
    // The fixture persisted the finished recorder output while setup was open. A fresh document reads the Drive catalog.
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    const panel = page.getByRole("region", { name: "Transcript" });
    await expect(panel.getByRole("status")).toHaveText("The automatic transcript could not be queued. Request a transcript again when space is available.");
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
    await expect(panel.getByText("Overlapping speech", { exact: true })).toBeVisible();
    await expect(panel.getByText("Uncertain speaker attribution")).toBeVisible();
    await expect(panel.getByText("Inaudible passage")).toHaveCount(0);
    const source = panel.getByText("Original recognition from whisper-1");
    await source.click();
    await expect(panel.getByText("Whisper average token log probability (avg_logprob) 0")).toBeVisible();
    await expect(panel.getByText("Whisper probability of no speech (no_speech_prob) 0")).toBeVisible();
    const evidenceImage = test.info().outputPath("original-speech-evidence.png");
    await panel.screenshot({ path: evidenceImage });
    await test.info().attach("original-speech-evidence", { path: evidenceImage, contentType: "image/png" });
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

    const found = await page.request.post(server.origin + "/workspace-api/capabilities/knowledge.search", {
      headers: { origin: server.origin }, data: { query: "resume", module: "transcription", ranking: "keyword" },
    });
    expect(found.ok()).toBe(true);
    const [citation] = (await found.json()).passages;
    expect(citation.anchor.kind).toBe("transcriptSegment");
    const citationHref = passageAnchorHref(citation.resource, citation.anchor, { passageId: citation.id, revision: citation.revision });
    expect(citationHref).toBeTruthy();
    await page.goto(server.origin + "/" + citationHref);
    await expect(page.getByText("Revised résumé.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Listen to original microphone" }).click();
    await expect.poll(() => page.getByLabel("Play the recording").evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);

    const partial = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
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

    const audio = await readFile(new URL("./support/silent-microphone.ogg", import.meta.url));
    const sample = { audio, durationMs: 120 };
    const segmented = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id, sample,
      [{ ...sample, startMs: 1000 }, { ...sample, startMs: 2_400_000 }]);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + segmented.id);
    await panel.getByRole("button", { name: "Generate transcript" }).click();
    await panel.getByRole("button", { name: "40:00", exact: true }).click();
    await expect(player).toHaveAttribute("src", new RegExp("/" + segmented.id + "/objects/microphone\\.1\\.ogg$"));
    await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.009);
    expect(await player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeLessThan(0.2);
    await test.info().attach("late-recording-segment", { body: await panel.screenshot(), contentType: "image/png" });

    const marked = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
    const silentCue = { text: "", language: "en", duration: 0.12, segments: [
      { type: "transcript.text.segment", id: "0", start: 0.02, end: 0.09, text: "", speaker: "unknown", marks: ["inaudible"] },
    ] };
    expect((await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "whisper-1", responses: [{ transcript: silentCue }] } })).ok()).toBe(true);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + marked.id);
    await panel.getByRole("button", { name: "Generate transcript" }).click();
    await expect(panel.getByText("Inaudible passage", { exact: true })).toBeVisible();
    await expect(panel.getByText("No speech was recognized.")).toHaveCount(0);
    await expect(panel.getByText(/Estimated voice|Uncertain speaker attribution|Whisper probability/)).toHaveCount(0);
    await panel.getByRole("button", { name: "0:01", exact: true }).click();
    await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThanOrEqual(0.019);
    const missing = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id, { audio: Buffer.from("unavailable"), durationMs: 1_801_000 });
    const old = (await db.recordings.get(principal.workspace.id, missing.id))!;
    await server.blobs.area("recording").remove(old.objects[0].key);
    const unavailable = await page.request.get(server.origin + "/workspace-api/recording/recordings/" + missing.id + "/objects/" + old.objects[0].name);
    expect(unavailable.status()).toBe(404);
    expect((await unavailable.json()).code).toBe("not_found");
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + missing.id);
    await expect(panel.getByRole("button", { name: "Generate transcript" })).toBeVisible();
    await panel.getByRole("button", { name: "Generate transcript" }).click();
    await expect(panel.getByRole("status")).toContainText("The original microphone is missing", { timeout: 20_000 });
    await page.reload();
    await expect(panel.getByRole("status")).toContainText("Restore the intact original");
  } finally { await db.close(); await stub.close(); await server.stop(); }
});

test("a recording owner follows its queue position and the speech service's earliest retry in the reader", async ({ page, request }) => {
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models", "embedded");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const stub = await startModelStub({ onTranscription: () => held });
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const capability = async (id: string, data: object) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
      const body = await response.json();
      expect(response.ok(), id + ": " + (body.code ?? response.status())).toBe(true);
      return { status: response.status(), body };
    };
    await configureSpeech(capability, stub);
    async function submit() {
      const { id } = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
      return { recording: id, task: (await capability("transcription.transcript.create", { recording: id })).body.transcript as string };
    }
    const running = await submit();
    const requests = async () => (await (await page.request.get(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; at: number }[])
      .filter(entry => entry.path === "/v1/audio/transcriptions");
    await expect.poll(async () => (await requests()).length).toBe(1);
    const ahead = await submit(), selected = await submit();
    // Keep the normal recording session but withhold the task's private metadata as an anonymous request would.
    const taskUrl = server.origin + "/workspace-api/capabilities/workspace.task.get";
    const refused = await request.post(taskUrl, { data: { id: selected.task }, headers: { origin: server.origin } });
    expect([401, 403, 404]).toContain(refused.status());
    let privateReads = 0;
    const withhold = async (route: Route) => { privateReads++; await route.fulfill({ response: refused }); };
    await page.route(taskUrl, withhold);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + selected.recording);
    const panel = page.getByRole("region", { name: "Transcript" }), status = panel.getByRole("status");
    await expect.poll(() => privateReads).toBe(1);
    await page.waitForResponse(response => response.url().endsWith("/capabilities/transcription.transcript.get"));
    await expect(status).toHaveText("Waiting for transcription");
    expect(privateReads).toBe(1);
    await page.unroute(taskUrl, withhold);
    await page.reload();
    await expect(status).toHaveText("1 task ahead in the transcription queue");
    await capability("workspace.task.cancel", { id: ahead.task });
    await expect(status).toHaveText("Next in the transcription queue");
    expect(await requests()).toHaveLength(1);
    expect((await capability("workspace.task.get", { id: running.task })).body.state).toBe("running");
    expect((await page.request.post(`http://127.0.0.1:${stub.port}/stub/script`, { data: { model: "whisper-1", responses: [{ status: 429, retryAfter: 6 }] } })).ok()).toBe(true);
    release();
    await expect(status).toContainText("Next attempt no earlier than");
    const task = (await capability("workspace.task.get", { id: selected.task })).body;
    expect(task.state).toBe("waiting");
    const { context } = (await capability("localization.preferences.get", {})).body;
    const expected = new Intl.DateTimeFormat(context.formatLocale, { timeZone: context.timeZone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: context.hourCycle }).format(task.runAfter);
    await expect(status).toContainText(expected);
    expect((await panel.boundingBox())?.width).toBe(960);
    await test.info().attach("pending-recording-transcript", { body: await panel.screenshot(), contentType: "image/png" });
    await expect(status).toHaveText("Transcription complete", { timeout: 20_000 });
    const calls = await requests();
    expect(calls).toHaveLength(3);
    expect(calls[2].at).toBeGreaterThanOrEqual(task.runAfter);
    await expect(panel.getByText("A short meeting.")).toBeVisible();
  } finally { release(); await db.close(); await stub.close(); await server.stop(); }
});
