import { expect, test, type Page } from "@playwright/test";
import { configureSpeech } from "../apps/api/src/transcription.testing.ts";
import type { RecordingView } from "../platform/core/src/call-artifacts.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { made, watchCapture } from "./support/meet-capture.ts";
import { startModelStub } from "./support/model-stub.mjs";

test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready" || process.env.WORKSPACE_TEST_EXPECT_RECORDER !== "ready",
  "Needs a running media service and recorder to capture the browser microphone.");
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

test("RTC-040: only the organizer opens the automatic transcript when different co-hosts start and stop recording", async ({ page: organizer, browser }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(CORE + ",files,drive,rtc,meet,recording,transcription,models", "embedded", {
    WORKSPACE_RECORDING_ALLOWED: "true", WORKSPACE_RECORDING_TRANSCRIPTION: "ready",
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
    await configureSpeech(asOrganizer, speech);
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
    for (const participant of [organizer, starter, stopper]) {
      await participant.goto("about:blank");
      await participant.goto(server.origin + "/#/meet/" + meeting.code);
      await participant.getByRole("button", { name: "Join now" }).click();
      await expect(participant.getByRole("button", { name: "Leave call" })).toBeVisible();
    }
    await organizer.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await expect.poll(async () => (await made(organizer)).map(track => track.source)).toContain("microphone");
    await starter.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    await starter.getByRole("button", { name: "Start recording", exact: true }).click();
    await starter.getByRole("dialog").getByRole("button", { name: "Start", exact: true }).click();
    await expect(stopper.locator(".mr-pill")).toBeVisible();
    await expect.poll(async () => (await recordings(starter))[0]?.tracks.some(track => track.source === "microphone" && track.state === "receiving"), { timeout: 30_000 }).toBe(true);
    // Leave the microphone running long enough for FFmpeg to receive and mux real Opus packets.
    await organizer.waitForTimeout(4_000);
    await stopper.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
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
    const calls = await (await organizer.request.get(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string; digest?: string }[];
    expect(calls.filter(call => call.path === "/v1/audio/transcriptions").map(call => call.digest)).toEqual([audio!.sha256]);
    const screenshot = info.outputPath("organizer-private-transcript.png");
    await panel.screenshot({ path: screenshot });
    await info.attach("organizer-private-transcript", { path: screenshot, contentType: "image/png" });
    for (const member of [starter, stopper]) {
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
});
