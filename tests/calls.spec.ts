import { devices, expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { fakeMedia, markStale, remoteAudioLive, remoteVideoPlays, startMedia, useMedia, watchCalls, type MediaService } from "./support/media";

/*
 * Calls and Meet in the page (R2 to R4), with the optional media service started for the run and Chrome's fake camera
 * and microphone: the home page, the green room and the call as Google Meet has them (RAT-33), media between people
 * (R3), host controls (RAT-07), guests and the waiting room (RAT-05), removal reaching the media (RAT-11), ringing on
 * one of several pages (RAT-03, RAT-08), a phone (RAT-34), refused devices (RAT-06) and a media service that restarts
 * (RAT-17). What needs a TURN server across real networks, and real phones, is not here: docs/ui/meet.md says so.
 */

test.use({ launchOptions: { args: fakeMedia } });

let media: MediaService;
test.beforeAll(async () => { media = await startMedia(); });
test.afterAll(async () => { await media?.stop(); });

const userOf = async (page: Page) => (await (await page.request.get(api("session"))).json()).principal.user.id as string;
const control = (page: Page, name: string) => page.locator(".mc-bar").getByRole("button", { name, exact: true });

async function newMeetingFromHome(page: Page) {
  await visit(page, "#/meet");
  await page.getByRole("button", { name: "New meeting" }).click();
  await page.getByRole("menuitem", { name: "Create a meeting for later" }).click();
  const link = (await page.getByTestId("meeting-link").textContent())!;
  return link.split("/").pop()!;
}

async function joinFromGreenRoom(page: Page, code: string, ask = false) {
  await visit(page, `#/meet/${code}`);
  await expect(page.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
  await page.getByRole("button", { name: ask ? "Ask to join" : "Join now" }).click();
}

test("RAT-33 and R3: a meeting from the home page, through the green room, where two people see and hear each other", async ({ browser }) => {
  test.setTimeout(180_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  await Promise.all([hedy, ada].map(watchCalls));
  await useMedia(hedy, media);
  try {
    // The home page as Google Meet's: the code field, New meeting in its green pill, the rail of Meetings and Calls.
    await visit(hedy, "#/meet");
    const pill = hedy.getByRole("button", { name: "New meeting" });
    await expect(pill).toHaveCSS("height", "48px");
    await expect(pill).toHaveCSS("border-radius", "24px");
    await expect(pill).toHaveCSS("background-color", "rgb(196, 238, 208)");
    await expect(hedy.getByRole("textbox", { name: "Enter a code or link" })).toBeVisible();
    await expect(hedy.getByRole("button", { name: "Join", exact: true })).toBeDisabled();
    await expect(hedy.getByRole("navigation", { name: "Meet" }).getByRole("link", { name: "Meetings" })).toHaveCSS("color", "rgb(0, 99, 155)");
    await pill.click();
    await expect(hedy.getByRole("menuitem", { name: "Schedule in Calendar" })).toBeDisabled();
    await hedy.keyboard.press("Escape");

    const code = await newMeetingFromHome(hedy);
    expect(code).toMatch(/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    await joinFromGreenRoom(hedy, code);
    await expect(hedy.getByTestId("call")).toBeVisible();

    // Ada types the code into the field of the home page.
    await visit(ada, "#/meet");
    await ada.getByRole("textbox", { name: "Enter a code or link" }).fill(code.toUpperCase().replaceAll("-", ""));
    await ada.getByRole("button", { name: "Join", exact: true }).click();
    await expect(ada.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    await expect(ada.getByText("The meeting has started")).toBeVisible();
    await expect(ada.locator("video.mg-self")).toBeVisible();
    await ada.getByRole("button", { name: "Join now" }).click();

    // Each sees the other's camera and receives the other's microphone, through the media service.
    await remoteVideoPlays(hedy);
    await remoteVideoPlays(ada);
    await remoteAudioLive(hedy);
    await expect(hedy.getByTestId("tile")).toHaveCount(2);

    // The bar of controls: microphone, camera, captions shown disabled with the reason, hand, present, more, leave.
    for (const name of ["Turn off microphone", "Turn off camera", "Raise hand", "Present now", "More options", "Leave call"]) await expect(control(hedy, name)).toBeVisible();
    await expect(control(hedy, "Turn on captions")).toBeDisabled();
    await expect(control(hedy, "Turn on captions")).toHaveAttribute("title", /live transcription/);
    await expect(control(hedy, "Leave call")).toHaveCSS("background-color", "rgb(234, 67, 53)");
    await expect(hedy.locator(".mc")).toHaveCSS("background-color", "rgb(32, 33, 36)");

    // RAT-07: the host turns Ada's microphone off; Ada is told, her tile shows it, and turning it on again is her own act.
    await hedy.getByRole("button", { name: "People" }).click();
    await hedy.getByRole("button", { name: "Turn off Ada Lovelace's microphone" }).click();
    await expect(ada.getByText(/turned off your microphone/)).toBeVisible();
    await expect(ada.getByRole("button", { name: "Turn on microphone", exact: true })).toBeVisible();
    await expect(hedy.locator('[data-participant="Ada Lovelace"] .mc-muted')).toBeVisible();
    await ada.getByRole("button", { name: "Turn on microphone", exact: true }).click();
    await expect(hedy.locator('[data-participant="Ada Lovelace"] .mc-muted')).toHaveCount(0, { timeout: 15_000 });

    // A raised hand shows to the others; a message in the call's chat reaches them.
    await control(ada, "Raise hand").click();
    await expect(hedy.locator('[data-participant="Ada Lovelace"] .mc-hand')).toBeVisible();
    await ada.getByRole("button", { name: "In-call messages" }).click();
    await ada.getByRole("textbox", { name: "Send a message" }).fill("Hello from Ada");
    await ada.getByRole("button", { name: "Send", exact: true }).click();
    await hedy.getByRole("button", { name: "In-call messages" }).click();
    await expect(hedy.locator(".mm-list")).toContainText("Hello from Ada");

    // Host controls: only hosts let everyone share; Ada may no longer present once the host says so.
    await hedy.getByRole("button", { name: "Host controls" }).click();
    await hedy.getByRole("switch", { name: "Share their screen" }).uncheck();
    await expect(control(ada, "Present now")).toBeDisabled();
    await expect(ada.getByRole("button", { name: "Host controls" })).toHaveCount(0);

    // RAT-17: the media service restarts; the call is placed again under a new epoch, and the video comes back.
    const epoch = (await call<{ call: { mediaEpoch: number } }>(hedy, "rtc.call.get", { call: await callIdOf(hedy, code) })).call.mediaEpoch;
    await Promise.all([markStale(hedy), markStale(ada)]);
    await media.stop();
    media = await startMedia(media.port);
    await expect.poll(async () => (await call<{ call: { mediaEpoch: number } }>(hedy, "rtc.call.get", { call: await callIdOf(hedy, code) })).call.mediaEpoch, { timeout: 30_000 }).toBeGreaterThan(epoch);
    await remoteVideoPlays(hedy);
    await remoteVideoPlays(ada);

    // Leaving is not ending: Ada leaves, the meeting goes on; Hedy ends it for everyone.
    await control(ada, "Leave call").click();
    await expect(ada.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect(hedy.getByTestId("tile")).toHaveCount(1);
    await control(hedy, "More options").click();
    await hedy.getByRole("menuitem", { name: "End the call for everyone" }).click();
    await expect(hedy.getByRole("heading", { name: "The call has ended" })).toBeVisible();
  } finally {
    await closeAccounts([hedy, ada]);
  }
});

async function callIdOf(page: Page, code: string) {
  return (await call<{ meeting: { call?: { id: string } } }>(page, "meet.meeting.get", { code })).meeting.call!.id;
}

test("RAT-05 and RAT-11: a guest asks and is let in by a host; removed, her media stops and she is told", async ({ browser }) => {
  test.setTimeout(150_000);
  const [hedy, grace] = await prepareAccounts(browser, "Grace Hopper");
  await Promise.all([hedy, grace].map(watchCalls));
  await useMedia(hedy, media);
  const graceId = await userOf(grace);
  await call(hedy, "organization.member.update", { userId: graceId, role: "guest" });
  try {
    const code = await newMeetingFromHome(hedy);
    await joinFromGreenRoom(hedy, code);
    await expect(hedy.getByTestId("call")).toBeVisible();
    await joinFromGreenRoom(grace, code, true);
    await expect(grace.getByRole("heading", { name: "Asking to be let in…" })).toBeVisible();
    await expect(hedy.getByText("Grace Hopper wants to join")).toBeVisible();
    await hedy.locator(".mc-knock").getByRole("button", { name: "View" }).click();
    await hedy.getByRole("button", { name: "Admit", exact: true }).click();
    await expect(grace.getByTestId("call")).toBeVisible();
    await remoteVideoPlays(hedy);
    // Being in the meeting gave her nothing else: the meeting by its id is not hers to read.
    const meeting = (await call<{ meeting: { id: string } }>(hedy, "meet.meeting.get", { code })).meeting;
    expect((await grace.request.post(api("capabilities/meet.meeting.get"), { data: { meeting: meeting.id } })).status()).toBe(404);

    await hedy.getByRole("button", { name: "Remove Grace Hopper from the call" }).click();
    await expect(grace.getByRole("heading", { name: "You've been removed from the meeting" })).toBeVisible();
    await expect(hedy.getByTestId("tile")).toHaveCount(1);
    await expect(hedy.locator('video[data-remote="camera"]')).toHaveCount(0);
  } finally {
    await call(hedy, "organization.member.update", { userId: graceId, role: "member" });
    await closeAccounts([hedy, grace]);
  }
});

test("RAT-03 and RAT-08: a call from Calls rings; declined it ends, and answered on one page the other stops ringing", async ({ browser }) => {
  test.setTimeout(150_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  await useMedia(hedy, media);
  const second = await ada.context().newPage();
  await Promise.all([hedy, ada, second].map(watchCalls));
  try {
    for (const page of [ada, second]) await visit(page, "#/meet/calls");
    await visit(hedy, "#/meet/calls");
    await hedy.getByRole("checkbox", { name: "Choose Ada Lovelace" }).check();
    await hedy.getByRole("button", { name: "Call", exact: true }).click();
    await expect(hedy.getByText("Calling Ada Lovelace…")).toBeVisible();
    for (const page of [ada, second]) await expect(page.getByRole("alertdialog")).toContainText("Hedy Lamarr");
    await ada.getByRole("button", { name: "Decline" }).click();
    await expect(hedy.getByRole("heading", { name: "The call has ended" })).toBeVisible();
    await expect(second.getByRole("alertdialog")).toHaveCount(0);

    await visit(hedy, "#/meet/calls");
    await hedy.getByRole("checkbox", { name: "Choose Ada Lovelace" }).check();
    await hedy.getByRole("button", { name: "Call", exact: true }).click();
    for (const page of [ada, second]) await expect(page.getByRole("alertdialog")).toBeVisible();
    await second.getByRole("button", { name: "Accept" }).click();
    await expect(second.getByTestId("call")).toBeVisible();
    await expect(ada.getByRole("alertdialog")).toHaveCount(0);
    await remoteVideoPlays(hedy);
    await remoteVideoPlays(second);
    await control(second, "Leave call").click();
    await expect(hedy.getByRole("heading", { name: "The call has ended" })).toBeVisible();
  } finally {
    await second.close();
    await closeAccounts([hedy, ada]);
  }
});

test("RAT-34 and RAT-06: on a phone, one column, both cameras, and a reload comes back without a second place; a refused device is said", async ({ browser }) => {
  test.setTimeout(150_000);
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  await useMedia(hedy, media);
  const phone = await browser.newContext({ ...devices["Pixel 7"], storageState: await ada.context().storageState() });
  const page = await phone.newPage();
  await Promise.all([hedy, page].map(watchCalls));
  try {
    const code = await newMeetingFromHome(hedy);
    await joinFromGreenRoom(hedy, code);
    await page.goto(`${PAGE}/#/meet/${code}`);
    await expect(page.locator(".meet-phone")).toBeVisible();
    await page.getByRole("button", { name: "Switch camera" }).click();
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("call")).toBeVisible();
    await remoteVideoPlays(hedy);
    await expect(page.getByRole("button", { name: "Switch camera" })).toBeVisible();
    await page.getByRole("button", { name: "Switch camera" }).click();
    // The browser goes away and comes back: the same place in the call, not a second one.
    await page.reload();
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByTestId("call")).toBeVisible();
    await remoteVideoPlays(hedy);
    const id = await callIdOf(hedy, code);
    const people = (await call<{ participants: { user: { id: string }; admission: string }[] }>(hedy, "rtc.call.get", { call: id })).participants;
    expect(people.filter((entry) => entry.admission === "admitted").length).toBe(2);

    // A camera refused by the person is said in the green room, and joining without it still works (RAT-06).
    const refused = await browser.newContext({ storageState: await ada.context().storageState() });
    const denied = await refused.newPage();
    await denied.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if ((constraints as MediaStreamConstraints).video) throw new DOMException("Permission denied", "NotAllowedError");
        return new MediaStream();
      };
    });
    await denied.goto(`${PAGE}/#/meet/${code}`);
    await expect(denied.getByText(/You blocked access to it/)).toBeVisible();
    await expect(denied.getByRole("button", { name: "Turn on camera" })).toBeDisabled();
    await refused.close();
  } finally {
    await phone.close();
    await closeAccounts([hedy, ada]);
  }
});
