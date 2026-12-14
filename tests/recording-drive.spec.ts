import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { made, shareTestTab, watchCapture } from "./support/meet-capture";
import type { RecordingView } from "../platform/core/src/call-artifacts.ts";
import { row, side } from "./support/workspace";

/*
 * A finished recording in Drive, as a person sees it (R5; the owner's answer of 2026-11-25: follow Google Meet,
 * support.google.com/meet/answer/9308681). The organizer records a meeting that is on now; the recording lands in their
 * Drive, in Meet Recordings, and opens there with its player; an invited colleague finds it under Shared with me.
 * Started while its meeting's Calendar event is on, it is attached to the event, and a guest opens it from there. Who
 * can open it changes when the organizer approves or revokes a Drive grant. The same rules are tested over HTTP and MCP.
 *
 * It needs real media and a recorder, which the default test servers do not have, and skips without them: the
 * media service as tests/meet-media.spec.ts says, a recorder (services/recorder) at WORKSPACE_RECORDING_URL with
 * WORKSPACE_RECORDING_SECRET, WORKSPACE_RECORDING_ALLOWED=true and an embedded worker on the workspace servers, and
 * WORKSPACE_TEST_EXPECT_MEDIA=ready with WORKSPACE_TEST_EXPECT_RECORDER=ready, which say all of that is there.
 */
test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready" || process.env.WORKSPACE_TEST_EXPECT_RECORDER !== "ready",
  "Needs the media service and a recorder beside the workspace: set WORKSPACE_TEST_EXPECT_MEDIA=ready and WORKSPACE_TEST_EXPECT_RECORDER=ready once they run.");
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });
test.setTimeout(180_000);

async function joinWithMicrophone(host: Page, code: string, participants = 1) {
  await watchCapture(host, PAGE);
  await visit(host, `#/meet/${code}`);
  await host.getByRole("button", { name: "Join now" }).click();
  await expect(host.getByTestId("tile")).toHaveCount(participants);
  await host.getByRole("button", { name: "Turn on microphone", exact: true }).click();
  await expect.poll(() => made(host).then(tracks => tracks.map(track => track.source)), { timeout: 30_000 }).toContain("microphone");
}

async function recordAudio(host: Page, meeting: string) {
  await expect.poll(async () => {
    const { recordings } = await call<{ recordings: RecordingView[] }>(host, "recording.recording.list", { origin: { type: "meet.meeting", id: meeting } });
    return recordings[0]?.tracks.some(track => track.source === "microphone" && track.state === "receiving" && track.offsetMs !== undefined);
  }, { timeout: 30_000 }).toBe(true);
  // The signed recorder status has confirmed microphone packets at the muxer.
}

test("the organizer and an invitee play a filed recording, and an uninvited colleague needs an approved Drive request (R5)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [host, ada, grace] = pages;
  try {
    const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
    const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
    const title = `Design review ${Date.now()}`;
    const { meeting } = await call<{ meeting: { id: string; code: string } }>(host, "meet.meeting.create",
      { title, start: Date.now() - 60_000, end: Date.now() + 3_600_000, invitees: [adaId] });

    // Hedy starts capture. Ada joins after it starts, with an independent microphone and camera.
    await shareTestTab(host);
    await joinWithMicrophone(host, meeting.code);
    await host.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Recording" });
    await expect(panel).toContainText("the recording goes to the meeting organizer's Drive, in Meet Recordings");
    await panel.getByRole("button", { name: "Start recording" }).click();
    const start = host.getByRole("dialog", { name: "Make sure everyone is ready" });
    await start.getByRole("checkbox", { name: "Include cameras and shared screens" }).check();
    await start.screenshot({ path: test.info().outputPath("recording-mode.png") });
    await start.getByRole("button", { name: "Start", exact: true }).click();
    await expect(host.locator(".mr-pill")).toBeVisible();
    await expect(panel).toContainText("Microphones, cameras and shared screens are being recorded");
    await joinWithMicrophone(ada, meeting.code, 2);
    await ada.getByRole("button", { name: "Turn on camera", exact: true }).click();
    await host.getByRole("button", { name: "Present", exact: true }).click();
    await expect.poll(async () => {
      const { recordings } = await call<{ recordings: RecordingView[] }>(host, "recording.recording.list", { origin: { type: "meet.meeting", id: meeting.id } });
      return recordings[0]?.tracks.filter(track => track.state === "receiving" && track.offsetMs !== undefined).map(track => track.source).sort();
    }, { timeout: 30_000 }).toEqual(["camera", "microphone", "microphone", "screen"]);
    await panel.getByRole("button", { name: "Stop recording" }).click();
    await host.getByRole("dialog", { name: "Stop recording?" }).getByRole("button", { name: "Stop recording", exact: true }).click();
    await expect(host.locator(".mr-pill")).toHaveCount(0);
    await ada.getByRole("button", { name: "Leave call" }).click();
    let file = "";
    await expect.poll(async () => {
      file = (await call<{ recordings: { drive?: { file: string } }[] }>(host, "recording.recording.list",
        { origin: { type: "meet.meeting", id: meeting.id } })).recordings[0]?.drive?.file ?? "";
      return file;
    }, { timeout: 60_000 }).toBeTruthy();

    await host.getByRole("button", { name: "Meeting details", exact: true }).click();
    const details = host.getByRole("complementary", { name: "Meeting details" });
    await details.getByRole("combobox", { name: "Recording track" }).selectOption({ label: "Hedy Lamarr · Shared screen" });
    const presentation = details.locator("video");
    await presentation.evaluate((element: HTMLVideoElement) => element.play());
    await expect.poll(() => presentation.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
    await host.getByRole("button", { name: "Leave call" }).click();
    await host.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "Just leave" }).click();

    // It is in her My Drive, in Meet Recordings, and opens with its player.
    await visit(host, "#/files");
    await host.getByRole("radio", { name: "List layout" }).click();
    await row(host, "Meet Recordings").dblclick();
    const recording = host.getByRole("row", { name: new RegExp(`^${title} \\(`) });
    await expect(recording).toBeVisible();
    await recording.dblclick();
    await expect(host.getByRole("heading", { name: new RegExp(`^${title} \\(`) })).toBeVisible();
    await expect(host.getByLabel("Play the recording")).toBeVisible();

    // Ada was invited and is of the organization: it is shared with her, and she plays it too.
    await visit(ada, "#/shared");
    await expect(side(ada, "Shared with me")).toHaveAttribute("aria-current", "page");
    await ada.getByRole("radio", { name: "List layout" }).click();
    const shared = ada.getByRole("row", { name: new RegExp(`^${title} \\(`) });
    await expect(shared).toBeVisible();
    await shared.dblclick();
    await expect(ada.getByLabel("Play the recording")).toBeVisible();
    await expect(ada.getByRole("link", { name: "Download" })).toBeVisible();

    const tracks = ada.getByRole("combobox", { name: "Recording track" });
    await expect(tracks.getByRole("option")).toHaveCount(4);
    await tracks.selectOption({ label: "Ada Lovelace · Microphone" });
    await expect(ada.locator("audio.mr-player")).toBeVisible();
    const audio = await ada.locator("audio.mr-player").getAttribute("src");
    await tracks.selectOption({ label: "Ada Lovelace · Camera" });
    const video = ada.locator("video.mr-player");
    await video.evaluate((element: HTMLVideoElement) => element.play());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
    const selected = await video.getAttribute("src");
    expect(selected).not.toBe(audio);
    await ada.locator(".mr-file-body").screenshot({ path: test.info().outputPath("recording-tracks.png") });
    const download = ada.getByRole("link", { name: "Download" });
    await expect(download).toHaveAttribute("href", selected + "?download=1");
    const [exported] = await Promise.all([ada.waitForEvent("download"), download.click()]);
    const source = (await call<RecordingView>(ada, "recording.recording.get", { recording: file })).objects.find(item => item.name === exported.suggestedFilename());
    expect(source?.mediaType.startsWith("video/")).toBe(true);
    const digest = createHash("sha256");
    const stream = await exported.createReadStream();
    for await (const chunk of stream!) digest.update(chunk);
    expect(digest.digest("hex")).toBe(source!.sha256);

    // The same Drive link the organizer shares opens the ordinary access request for an uninvited colleague.
    const link = `#/file/${encodeURIComponent(file)}`;
    const mediaUrl = await ada.getByLabel("Play the recording").getAttribute("src");
    expect(mediaUrl).toBeTruthy();
    const range = () => grace.request.get(new URL(mediaUrl!, PAGE).href, { headers: { Range: "bytes=0-3" } });
    await visit(grace, link);
    await expect(grace.getByRole("heading", { name: "File unavailable" })).toBeVisible();
    await expect(grace.getByRole("main")).not.toContainText(title);
    await expect(grace.getByLabel("Play the recording")).toHaveCount(0);
    const ask = grace.getByRole("region", { name: "Ask for access" });
    await ask.getByRole("button", { name: "Ask for access" }).click();
    await expect(ask.getByRole("status")).toContainText("Asked.");
    expect((await range()).status()).toBe(404);
    const requestLink = await ask.getByRole("link", { name: "See your request" }).getAttribute("href");
    expect(requestLink).toBeTruthy();
    await visit(host, requestLink!);
    await host.getByRole("button", { name: "Let Grace Hopper open it" }).click();
    await expect(host.getByRole("main").getByRole("status")).toHaveText("Approved");
    await visit(grace, link);
    const player = grace.getByLabel("Play the recording");
    await expect(player).toBeVisible();
    await player.evaluate((element: HTMLMediaElement) => element.play());
    await expect.poll(() => player.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThan(0);
    const played = await range();
    expect(played.status()).toBe(206);
    expect(await played.body()).toHaveLength(4);
    await call(host, "drive.access.revoke", { id: file, subject: { kind: "user", id: graceId } });
    expect((await range()).status()).toBe(404);
    await visit(grace, link);
    await expect(grace.getByRole("heading", { name: "File unavailable" })).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("a recording started while its meeting's Calendar event is on is attached to the event, and its guest opens it from there (R5)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, ada] = pages;
  try {
    const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
    const title = `Roadmap review ${Date.now()}`;
    const start = Date.now() - 60_000, end = Date.now() + 3_600_000;
    const { meeting } = await call<{ meeting: { id: string; code: string } }>(host, "meet.meeting.create", { title, start, end, invitees: [adaId] });
    // The event the meeting is held at links it, as a program gives it: Calendar has no conferencing of its own yet.
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    await call(host, "calendar.event.create", { title, time: { kind: "instant", start: iso(start), end: iso(end) }, attendees: [adaId], attachments: [{ type: "meet.meeting", id: meeting.id }] });

    await joinWithMicrophone(host, meeting.code);
    await host.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Recording" });
    await panel.getByRole("button", { name: "Start recording" }).click();
    await host.getByRole("dialog", { name: "Make sure everyone is ready" }).getByRole("button", { name: "Start", exact: true }).click();
    await expect(host.locator(".mr-pill")).toBeVisible();
    await recordAudio(host, meeting.id);
    await panel.getByRole("button", { name: "Stop recording" }).click();
    await host.getByRole("dialog", { name: "Stop recording?" }).getByRole("button", { name: "Stop recording", exact: true }).click();
    await host.getByRole("button", { name: "Leave call" }).click();
    await host.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "Just leave" }).click();
    let file = "";
    await expect.poll(async () => {
      file = (await call<{ recordings: { drive?: { file: string } }[] }>(host, "recording.recording.list", { origin: { type: "meet.meeting", id: meeting.id } })).recordings[0]?.drive?.file ?? "";
      return file;
    }, { timeout: 60_000 }).toBeTruthy();

    // Ada, a guest of the event the meeting invites, finds the recording among the event's attachments and opens it.
    const today = new Date().toISOString().slice(0, 10);
    await visit(ada, `#/calendar/day/${today}`);
    await ada.getByRole("button", { name: new RegExp(`^${title}, `) }).first().click();
    const details = ada.getByRole("dialog", { name: title, exact: true });
    const attachments = details.getByRole("list", { name: "Attachments" });
    await expect.poll(async () => attachments.getByRole("link", { name: "Open file" }).count(), { timeout: 30_000 }).toBe(1);
    const open = attachments.getByRole("link", { name: "Open file" });
    await expect(open).toHaveAttribute("href", `#/file/${encodeURIComponent(file)}`);
    await open.click();
    await expect(ada.getByLabel("Play the recording")).toBeVisible();
  } finally { await closeAccounts(pages); }
});
