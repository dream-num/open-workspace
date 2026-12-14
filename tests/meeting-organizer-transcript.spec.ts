import { writeFile } from "node:fs/promises";
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import type { RecordingView } from "../platform/core/src/call-artifacts.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { made, watchCapture } from "./support/meet-capture.ts";
import { startModelStub } from "./support/model-stub.mjs";

test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready" || process.env.WORKSPACE_TEST_EXPECT_RECORDER !== "ready",
  "Needs a running media service and recorder to capture the browser microphone.");
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const requestedRun = process.env.WORKSPACE_TEST_RECORDING_NOTES === "requested";
test("RTC-040 and RTC-048: a co-host admission starts recording and only the organizer receives the cited Smart Doc", async ({ page, browser }, info) => {
  test.skip(requestedRun, "The private qualification selected the in-call request.");
  await organizerRecording(page, browser, info, false);
});

test("RTC-048: an organizer requests private cited notes in a live recording and leaves before filing", async ({ page, browser }, info) => {
  test.skip(!requestedRun, "Run the requested-notes qualification with the native media service and recorder.");
  await organizerRecording(page, browser, info, true);
});

async function organizerRecording(organizer: Page, browser: Browser, info: TestInfo, requested: boolean) {
  test.setTimeout(180_000);
  if (requested) await organizer.setViewportSize({ width: 1440, height: 900 });
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models,minutes,office", "embedded", {
    WORKSPACE_RECORDING_ALLOWED: "true", WORKSPACE_RECORDING_TRANSCRIPTION: requested ? "off" : "ready",
  });
  const speech = await startModelStub();
  const starter = await browser.newPage(), stopper = await browser.newPage();
  const session = async (page: Page) => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal;
  const call = (page: Page, id: string, data: object) => page.request.post(server.origin + "/workspace-api/capabilities/" + id, {
    data, headers: { origin: server.origin },
  });
  const asOrganizer = async (id: string, data: object) => {
    const answer = await call(organizer, id, data);
    expect(answer.ok(), id + ": " + await answer.text()).toBe(true);
    return { status: answer.status(), body: await answer.json() };
  };
  try {
    await organizer.goto(server.link);
    await makeAdministrator(organizer);
    await expect(organizer.getByRole("heading", { name: "The administrator and the organization" })).toBeHidden();
    await expect.poll(async () => (await session(organizer))?.user?.name).toBe("Ada Lovelace");
    await expect.poll(async () => (await session(organizer))?.workspace?.id).toBe("default");
    const owner = (await session(organizer)).user.id;
    await configureMinutes(asOrganizer, speech);
    if (!requested) for (const key of ["recording.autoStart", "minutes.automatic"]) await asOrganizer("admin.setting.change", { key, value: true, expectedVersion: 0 });
    const cohosts: string[] = [];
    for (const [member, name, email] of [[starter, "Bob Partner", "bob@example.test"], [stopper, "Grace Partner", "grace@example.test"]] as const) {
      const { body } = await asOrganizer("organization.invitation.create", { email, link: true });
      await member.goto(body.link);
      await member.getByLabel("Your name").fill(name);
      const password = member.getByRole("button", { name: "Use a password instead" });
      if (await password.isVisible()) await password.click();
      await member.getByLabel("Create a password").fill("orchard river pebble silver");
      await member.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
      await member.getByRole("button", { name: "Create account" }).click();
      await expect.poll(async () => (await session(member))?.user?.name).toBe(name);
      await expect.poll(async () => (await session(member))?.workspace?.id).toBe("default");
      cohosts.push((await session(member)).user.id);
    }
    const { meeting } = (await asOrganizer("meet.meeting.create", {
      title: "Design review", start: Date.now() - 60_000, end: Date.now() + 3_600_000, invitees: cohosts,
    })).body;
    const recordings = async (person: Page): Promise<RecordingView[]> => {
      const answer = await call(person, "recording.recording.list", { origin: { type: "meet.meeting", id: meeting.id } });
      expect(answer.ok()).toBe(true);
      return (await answer.json()).recordings;
    };
    await asOrganizer("meet.meeting.update", { meeting: meeting.id, cohosts });
    await watchCapture(organizer, server.origin);
    for (const participant of [starter, organizer, stopper]) {
      await participant.goto("about:blank");
      await participant.goto(server.origin + "/#/meet/" + meeting.code);
      await participant.getByRole("button", { name: "Join now" }).click();
      await expect(participant.getByRole("button", { name: "Leave call" })).toBeVisible();
    }
    const recordingPanel = (member: Page) => member.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true });
    if (requested) {
      await recordingPanel(organizer).click();
      const before = organizer.getByRole("complementary", { name: "Recording" });
      await expect(before.getByRole("button", { name: "Start recording" })).toBeVisible();
      await expect(before.getByRole("button", { name: "Request private notes" })).toHaveCount(0);
      const screenshot = info.outputPath("before-recording.png");
      await before.screenshot({ path: screenshot });
      await info.attach("before-recording", { path: screenshot, contentType: "image/png" });
      await recordingPanel(organizer).click();
      await recordingPanel(starter).click();
      await starter.getByRole("button", { name: "Start recording" }).click();
      await starter.getByRole("dialog").getByRole("button", { name: "Start", exact: true }).click();
    }
    await organizer.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await expect.poll(async () => (await made(organizer)).map(track => track.source)).toContain("microphone");
    await expect(stopper.locator(".mr-pill")).toBeVisible();
    await expect.poll(async () => (await recordings(starter))[0]?.tracks.some(track => track.source === "microphone" && track.state === "receiving"), { timeout: 30_000 }).toBe(true);
    if (requested) {
      await recordingPanel(organizer).click();
      const panel = organizer.getByRole("complementary", { name: "Recording" });
      const request = panel.getByRole("button", { name: "Request private notes" });
      await expect(request).toBeVisible();
      await expect(starter.getByRole("button", { name: "Request private notes" })).toHaveCount(0);
      const screenshot = info.outputPath("request-private-notes.png"), layout = info.outputPath("request-layout.json");
      await panel.screenshot({ path: screenshot });
      await writeFile(layout, JSON.stringify({ viewport: organizer.viewportSize(), panel: await panel.boundingBox(), button: await request.boundingBox() }));
      await info.attach("request-private-notes", { path: screenshot, contentType: "image/png" });
      await info.attach("request-layout", { path: layout, contentType: "application/json" });
      await request.click();
      await expect(panel.getByText("Private notes requested for this recording.")).toBeVisible();
      await recordingPanel(organizer).click();
      await recordingPanel(organizer).click();
      await expect(panel.getByText("Private notes requested for this recording.")).toBeVisible();
    }
    const track = (await recordings(starter))[0].tracks.find(track => track.source === "microphone")!;
    const citation = track.id + ":0";
    const item = { kind: "topic", text: "A short meeting.", segments: [citation], due: null };
    const script = await organizer.request.post(`http://127.0.0.1:${speech.port}/stub/script`, {
      data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [item] }) }] },
    });
    expect(script.ok()).toBe(true);
    // Leave the microphone running long enough for FFmpeg to receive and mux real Opus packets.
    await organizer.waitForTimeout(4_000);
    if (requested) {
      await organizer.getByRole("button", { name: "Leave call" }).click();
      await organizer.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "Just leave" }).click();
      await expect(organizer.getByRole("button", { name: "Leave call" })).toBeHidden();
    }
    await recordingPanel(stopper).click();
    await stopper.getByRole("button", { name: "Stop recording", exact: true }).click();
    await stopper.getByRole("dialog").getByRole("button", { name: "Stop recording", exact: true }).click();
    await expect.poll(async () => (await recordings(starter))[0]?.state, { timeout: 60_000 }).toMatch(/^(ready|partial|failed)$/);
    const [finished] = await recordings(starter);
    expect(finished.state, finished.tracks.map(track => track.reason).join(", ") || finished.reason).toBe("ready");
    await expect.poll(async () => (await recordings(organizer))[0]?.drive?.owner).toBe(owner);
    const [recording] = await recordings(organizer);
    expect(recording.startedBy.id).toBe(cohosts[0]);
    expect(recording.state).toBe("ready");
    const audio = recording.objects.find(object => object.mediaType === "audio/ogg");
    expect(audio?.durationMs).toBeGreaterThan(0);
    const args = { recording: recording.id, sourceRevision: recording.revision };
    const find = async () => (await asOrganizer("transcription.transcript.find", args)).body.transcript;
    await expect.poll(find).toBeTruthy();
    const transcript = await find(), file = server.origin + "/#/file/" + recording.drive!.file;
    await organizer.goto("about:blank");
    await organizer.goto(file);
    const panel = organizer.getByRole("region", { name: "Transcript" });
    await expect(panel.getByText("A short meeting.", { exact: true })).toBeVisible({ timeout: 30_000 });
    const findDoc = async () => {
      const { summary } = (await asOrganizer("minutes.summary.find", { transcript })).body;
      if (!summary) return;
      return (await asOrganizer("minutes.summary.get", { summary })).body.documentRef?.id as string | undefined;
    };
    await expect.poll(findDoc, { timeout: 60_000 }).toBeTruthy();
    const document = (await findDoc())!;
    const content = await asOrganizer("office.doc.read", { id: document });
    expect(String(content.body)).toContain(citation);
    expect(String(content.body)).toContain(item.text);
    const calls = await (await organizer.request.get(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string; digest?: string }[];
    expect(calls.filter(call => call.path === "/v1/audio/transcriptions").map(call => call.digest)).toEqual([audio!.sha256]);
    const screenshot = info.outputPath("organizer-private-transcript.png");
    await panel.screenshot({ path: screenshot });
    await info.attach("organizer-private-transcript", { path: screenshot, contentType: "image/png" });
    for (const member of [starter, stopper]) {
      expect([403, 404]).toContain((await call(member, "office.doc.read", { id: document })).status());
      expect((await recordings(member))[0]?.you.read).toBe(true);
      await member.goto("about:blank");
      await member.goto(file);
      const player = member.getByLabel("Play the recording");
      await expect(player).toBeVisible();
      await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.duration)).toBeGreaterThan(0);
      const result = await call(member, "transcription.transcript.find", args);
      expect(result.ok()).toBe(true);
      expect(await result.json()).toEqual({});
      await expect(member.getByText("A short meeting.", { exact: true })).toHaveCount(0);
      const refused = await call(member, "transcription.transcript.get", { transcript });
      expect([403, 404]).toContain(refused.status());
    }
  } finally {
    await starter.close();
    await stopper.close();
    await server.stop();
    await speech.close();
  }
}
