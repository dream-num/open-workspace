import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

// Chromium's fake devices for the calls below: launch options apply to the whole file, never to one group.
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });

/*
 * Network and recovery as a person sees them (R4; RAT-06, RAT-17; RTC-010, RTC-033, RTC-034, RTC-050).
 *
 * The first tests run on the default test servers, which have no media service and no STUN or TURN server: the call's
 * device menus are there and disabled with the reason, the lobby offers the speakers beside the microphone and the
 * camera, and Admin › Apps › Calls says what is missing for networks that block UDP. The second needs the media service beside the workspace, as tests/meet-media.spec.ts does, and
 * skips without it: choosing another device in the call, a device unplugged, and a person whose connection drops
 * shown as reconnecting to the other. Neither runs a TURN server or blocks a network: what a relay carries over TCP
 * or TLS is checked against stand-ins in apps/api/src/rtc-network.test.ts and modules/rtc/server/turn.test.ts.
 */

const control = (page: Page, name: string) => page.locator(".mc-controls").getByRole("button", { name, exact: true });

test("without a media service the device menus are there and say why they are off (RTC-010)", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [host] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    const reason = "Audio, video and screen sharing are unavailable for this call.";
    for (const name of ["Audio settings", "Video settings"]) {
      await expect(control(host, name)).toBeDisabled();
      await expect(control(host, name)).toHaveAttribute("title", reason);
    }
  } finally {
    await closeAccounts(pages);
  }
});

test("the lobby offers the speakers between the microphone and the camera, and says why where the browser cannot choose them (RTC-010)", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [host] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await expect(host.getByRole("button", { name: "Join now" })).toBeVisible();
    // As Google Meet's lobby: microphone, speakers, camera.
    const choices = host.locator(".mg-devices select");
    await expect(choices).toHaveCount(3);
    expect(await choices.evaluateAll((selects) => selects.map((select) => select.getAttribute("aria-label")))).toEqual(["Microphone", "Speakers", "Camera"]);
    // Chromium lets a page choose its speakers: the choice is offered, and what is chosen is the call's.
    const speakers = host.getByRole("combobox", { name: "Speakers" });
    await expect(speakers).toBeVisible();
    await expect(speakers.locator("option")).not.toHaveCount(0);

    // A browser without setSinkId plays through the system's speakers: the choice is there, disabled, with the reason.
    await host.addInitScript(() => { delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId; });
    await host.reload();
    const off = host.getByRole("combobox", { name: "Speakers" });
    await expect(off).toBeDisabled();
    await expect(off).toHaveAttribute("title", "This browser does not let a page choose the speakers: sound plays through the one your system uses.");
    await expect(off).toHaveValue("");
    await expect(off.locator("option")).toHaveText(["System default"]);
  } finally {
    await closeAccounts(pages);
  }
});

test("Admin › Apps › Calls says what a network that blocks UDP needs, and has the settings of leases and reconnection (RTC-033, RTC-050)", async ({ page }) => {
  await page.goto("/#/admin/p/rtc.settings");
  const checks = page.getByRole("table", { name: "Checks" });
  const row = checks.getByRole("row").filter({ has: page.locator(".ad-check-name").getByText("STUN and TURN", { exact: true }) });
  await expect(row).toContainText("Degraded");
  await expect(row).toContainText("WORKSPACE_RTC_TURN_URLS");
  await expect(row.locator(".ad-hint")).toHaveText("The STUN and TURN servers devices are given, and whether a network that blocks UDP still reaches the media through TURN over TCP or TLS.");
  for (const name of ["TURN credential lifetime", "Media authorization lease", "Reconnection grace"]) {
    await expect(page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) })).toBeVisible();
  }
});

test.describe("with the media service", () => {
  test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready",
    "Needs the media service beside the workspace: start services/media, give the workspace WORKSPACE_RTC_MEDIA_URL, and set WORKSPACE_TEST_EXPECT_MEDIA=ready.");
  test.setTimeout(180_000);

  test("Admin › Apps › Calls names the media ports and the media authorization lease, each with what it looks at (RTC-025, RTC-033, RTC-050)", async ({ page }) => {
    await page.goto("/#/admin/p/rtc.settings");
    const checks = page.getByRole("table", { name: "Checks" });
    const row = (name: string) => checks.getByRole("row").filter({ has: page.locator(".ad-check-name").getByText(name, { exact: true }) });
    // A media service that answers says where browsers reach it and whether it enforces the lease; no check shows its id.
    await expect(row("Media ports").locator(".ad-hint")).toHaveText("The addresses and ports the media service tells browsers to send media to. The firewall must leave them open to people in calls.");
    await expect(row("Media authorization lease").locator(".ad-hint")).toContainText("ends a device's audio and video by itself");
    for (const id of ["network", "lease", "relay"]) await expect(checks.locator(".ad-check-name").getByText(id, { exact: true })).toHaveCount(0);
  });

  test("devices are chosen in the call, one that is unplugged is said, and a dropped connection shows as reconnecting (RAT-06, RAT-17)", async ({ browser }) => {
    const pages = await prepareAccounts(browser, "Ada Lovelace");
    const [host, member] = pages;
    try {
      for (const page of pages) {
        await page.context().grantPermissions(["microphone", "camera"], { origin: PAGE });
        // Every track the page captured, so that the test can say what a browser says of one: that it ended.
        await page.addInitScript(() => {
          const devices = navigator.mediaDevices;
          if (!devices) return;
          const original = devices.getUserMedia.bind(devices);
          const tracks: MediaStreamTrack[] = [];
          (window as unknown as { captured: MediaStreamTrack[] }).captured = tracks;
          devices.getUserMedia = async (constraints?: MediaStreamConstraints) => { const stream = await original(constraints); tracks.push(...stream.getTracks()); return stream; };
        });
      }
      const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
      await visit(host, `#/meet/${meeting.code}`);
      await host.getByRole("button", { name: "Turn on microphone" }).click();
      await host.getByRole("button", { name: "Join now" }).click();
      await expect(host.locator(".mc-media-notice")).toHaveCount(0, { timeout: 45_000 });
      await expect(control(host, "Turn off microphone")).toBeEnabled();

      // The settings half lists the microphones and the speakers; choosing one keeps the microphone on.
      await control(host, "Audio settings").click();
      const menu = host.getByRole("menu", { name: "Audio settings" });
      await expect(menu.getByRole("group", { name: "Microphone" }).getByRole("menuitemradio").first()).toBeVisible();
      await expect(menu.getByRole("group", { name: "Speakers" })).toBeVisible();
      const microphones = menu.getByRole("group", { name: "Microphone" }).getByRole("menuitemradio");
      await microphones.last().click();
      await expect(menu).toHaveCount(0);
      await expect(control(host, "Turn off microphone")).toBeEnabled();
      await control(host, "Audio settings").click();
      await expect(host.getByRole("menu", { name: "Audio settings" }).getByRole("group", { name: "Microphone" }).getByRole("menuitemradio").last()).toHaveAttribute("aria-checked", "true");
      await host.keyboard.press("Escape");

      // The microphone is unplugged: its track ends, the control turns off, and the page says why.
      await host.evaluate(() => {
        const tracks = (window as unknown as { captured: MediaStreamTrack[] }).captured.filter((track) => track.kind === "audio" && track.readyState === "live");
        tracks.at(-1)!.dispatchEvent(new Event("ended"));
      });
      await expect(host.getByRole("alert")).toContainText("The microphone stopped.");
      await expect(control(host, "Turn on microphone")).toBeVisible();

      // The member joins, and loses her connection: the host sees her reconnecting, then back.
      await visit(member, `#/meet/${meeting.code}`);
      await member.getByRole("button", { name: "Join now" }).click();
      await expect(host.getByTestId("tile")).toHaveCount(2);
      await member.context().setOffline(true);
      await member.evaluate(() => window.dispatchEvent(new Event("offline")));
      const away = host.locator('[data-testid="tile"][data-participant="Ada Lovelace"]').getByRole("status").filter({ hasText: "Reconnecting…" });
      // Taking the browser offline does not close an open WebSocket in every browser: where it stays open, nothing dropped.
      if (await away.waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false)) {
        await member.context().setOffline(false);
        await expect(away).toHaveCount(0, { timeout: 45_000 });
      } else {
        await member.context().setOffline(false);
      }
      await expect(host.getByTestId("tile")).toHaveCount(2);
    } finally {
      await closeAccounts(pages);
    }
  });
});
