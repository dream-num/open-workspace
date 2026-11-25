import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { row, side } from "./support/workspace";

/*
 * A finished recording in Drive, as a person sees it (R5; the owner's answer of 2026-11-25: follow Google Meet,
 * support.google.com/meet/answer/9308681). The organizer records a meeting that is on now; the recording lands in their
 * Drive, in Meet Recordings, and opens there with its player; an invited colleague finds it under Shared with me.
 * Started while its meeting's Calendar event is on, it is attached to the event, and a guest opens it from there. Who
 * may and may not open it is held over HTTP and MCP by apps/api/src/recording-drive.test.ts and recording-calendar.test.ts.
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

test("the organizer finds a meeting's recording in Meet Recordings in Drive and plays it, and an invited colleague finds it shared with them (R5)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, ada] = pages;
  try {
    await host.context().grantPermissions(["microphone"], { origin: PAGE });
    const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
    const title = `Design review ${Date.now()}`;
    const { meeting } = await call<{ meeting: { id: string; code: string } }>(host, "meet.meeting.create",
      { title, start: Date.now() - 60_000, end: Date.now() + 3_600_000, invitees: [adaId] });

    // Hedy organizes and records the meeting while it is on, with her microphone.
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Turn on microphone" }).click();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Recording" });
    await expect(panel).toContainText("the recording goes to the meeting organizer's Drive, in Meet Recordings");
    await panel.getByRole("button", { name: "Start recording" }).click();
    await host.getByRole("dialog", { name: "Make sure everyone is ready" }).getByRole("button", { name: "Start", exact: true }).click();
    await expect(host.locator(".mr-pill")).toBeVisible();
    await host.waitForTimeout(3000);
    await panel.getByRole("button", { name: "Stop recording" }).click();
    await host.getByRole("dialog", { name: "Stop recording?" }).getByRole("button", { name: "Stop recording", exact: true }).click();
    await expect(host.locator(".mr-pill")).toHaveCount(0);
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect.poll(async () => (await call<{ recordings: { drive?: { owner: string } }[] }>(host, "recording.recording.list",
      { origin: { type: "meet.meeting", id: meeting.id } })).recordings[0]?.drive?.owner, { timeout: 60_000 }).toBeTruthy();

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
  } finally { await closeAccounts(pages); }
});

test("a recording started while its meeting's Calendar event is on is attached to the event, and its guest opens it from there (R5)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, ada] = pages;
  try {
    await host.context().grantPermissions(["microphone"], { origin: PAGE });
    const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
    const title = `Roadmap review ${Date.now()}`;
    const start = Date.now() - 60_000, end = Date.now() + 3_600_000;
    const { meeting } = await call<{ meeting: { id: string; code: string } }>(host, "meet.meeting.create", { title, start, end, invitees: [adaId] });
    // The event the meeting is held at links it, as a program gives it: Calendar has no conferencing of its own yet.
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    await call(host, "calendar.event.create", { title, time: { kind: "instant", start: iso(start), end: iso(end) }, attendees: [adaId], attachments: [{ type: "meet.meeting", id: meeting.id }] });

    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Turn on microphone" }).click();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.locator(".mc-bar-end").getByRole("button", { name: "Recording", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Recording" });
    await panel.getByRole("button", { name: "Start recording" }).click();
    await host.getByRole("dialog", { name: "Make sure everyone is ready" }).getByRole("button", { name: "Start", exact: true }).click();
    await expect(host.locator(".mr-pill")).toBeVisible();
    await host.waitForTimeout(3000);
    await panel.getByRole("button", { name: "Stop recording" }).click();
    await host.getByRole("dialog", { name: "Stop recording?" }).getByRole("button", { name: "Stop recording", exact: true }).click();
    await host.getByRole("button", { name: "Leave call" }).click();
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
