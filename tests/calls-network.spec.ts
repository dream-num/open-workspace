import { expect, test, type Page } from "@playwright/test";
import type { CallSnapshot } from "../platform/core/src/call";
import { call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { made, watchCapture, type Recorded, type Signaled } from "./support/meet-capture";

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

interface TestSignal { callSocket: WebSocket; resume(): void; openingHeld: boolean }
async function completedOpens(page: Page) {
  return page.evaluate(() => {
    const { signaled } = window as unknown as { signaled: Signaled };
    const opens = new Set(signaled.flatMap(entry => entry.sent?.method === "session.open" ? [entry.sent.requestId] : []));
    return signaled.filter(entry => entry.got?.result && opens.has(entry.got.requestId!)).length;
  });
}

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
      for (const page of pages) await watchCapture(page, PAGE);
      const currentMicrophone = () => host.evaluate(() => (window as unknown as { recorded: Recorded }).recorded
        .flatMap(item => item.tracks).filter(track => track.kind === "audio" && track.readyState === "live").at(-1)?.getSettings().deviceId);
      const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
      await visit(host, `#/meet/${meeting.code}`);
      await host.getByRole("button", { name: "Turn on microphone" }).click();
      await expect.poll(currentMicrophone, { timeout: 15_000 }).toBeTruthy();
      await host.getByRole("button", { name: "Join now" }).click();
      await expect(host.locator(".mc-media-notice")).toHaveCount(0, { timeout: 45_000 });
      await expect(control(host, "Turn off microphone")).toBeEnabled();

      const firstMicrophone = await currentMicrophone();
      expect(firstMicrophone).toBeTruthy();
      await expect.poll(() => made(host)).toContainEqual({ source: "microphone", id: expect.any(String) });
      const initialProducers = await made(host);

      // The other microphone captures a fresh track through the existing producer.
      await control(host, "Audio settings").click();
      const menu = host.getByRole("menu", { name: "Audio settings" });
      await expect(menu.getByRole("group", { name: "Microphone" }).getByRole("menuitemradio").first()).toBeVisible();
      await expect(menu.getByRole("group", { name: "Speakers" })).toBeVisible();
      const microphones = menu.getByRole("group", { name: "Microphone" }).getByRole("menuitemradio");
      await microphones.last().click();
      await expect.poll(async () => {
        const selected = await currentMicrophone();
        return Boolean(selected && selected !== firstMicrophone);
      }).toBe(true);
      expect(await made(host)).toEqual(initialProducers);
      await expect(menu).toHaveCount(0);
      await expect(control(host, "Turn off microphone")).toBeEnabled();
      await control(host, "Audio settings").click();
      await expect(host.getByRole("menu", { name: "Audio settings" }).getByRole("group", { name: "Microphone" }).getByRole("menuitemradio").last()).toHaveAttribute("aria-checked", "true");
      await host.keyboard.press("Escape");

      // The microphone is unplugged: its track ends, the control turns off, and the page says why.
      await host.evaluate(() => {
        const track = (window as unknown as { recorded: Recorded }).recorded.flatMap(item => item.tracks)
          .filter(item => item.kind === "audio" && item.readyState === "live").at(-1)!;
        track.stop();
        track.dispatchEvent(new Event("ended"));
      });
      await expect(host.getByRole("alert")).toContainText("The microphone stopped.");
      await expect(control(host, "Turn on microphone")).toBeVisible();

      // The member joins, and loses her connection: the host sees her reconnecting, then back.
      await visit(member, `#/meet/${meeting.code}`);
      await member.getByRole("button", { name: "Join now" }).click();
      await expect(host.getByTestId("tile")).toHaveCount(2);
      const room = await call<{ meeting: { call: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code });
      const snapshot = () => call<CallSnapshot>(host, "rtc.call.get", { call: room.meeting.call.id });
      const peer = async () => (await snapshot()).participants.find(person => person.user.name === "Ada Lovelace");
      await expect.poll(() => completedOpens(member), { timeout: 45_000 }).toBe(1);
      await expect.poll(async () => (await peer())?.endpoints.map(endpoint => endpoint.state)).toEqual(["connected"]);
      const participant = (await peer())!;
      const endpoint = participant.endpoints[0].id;
      const away = host.locator('[data-testid="tile"][data-participant="Ada Lovelace"]').getByRole("status").filter({ hasText: "Reconnecting…" });

      // The reconnect may obtain a grant over HTTP even while the signaling path is interrupted.
      await member.evaluate(() => {
        const link = window as unknown as TestSignal;
        const restored = new Promise<void>(resolve => { link.resume = resolve; });
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function(data) {
          if (new URL(this.url).pathname === "/workspace-api/rtc/signaling" && typeof data === "string" && JSON.parse(data).method === "session.open") {
            link.openingHeld = true;
            void restored.then(() => send.call(this, data));
          } else send.call(this, data);
        };
        if (link.callSocket.readyState !== WebSocket.OPEN) throw new Error("The admitted browser signaling connection is not open.");
        link.callSocket.close(4000, "Test connection interrupted");
      });
      try {
        await expect(away).toBeVisible({ timeout: 15_000 });
        await expect.poll(() => member.evaluate(() => (window as unknown as TestSignal).openingHeld)).toBe(true);
        expect((await peer())?.endpoints).toMatchObject([{ id: endpoint, state: "reconnecting" }]);
      } finally { await member.evaluate(() => (window as unknown as TestSignal).resume()); }
      await expect.poll(() => completedOpens(member), { timeout: 45_000 }).toBe(2);
      await expect.poll(async () => {
        const current = await peer();
        return [current?.id, current?.endpoints.map(device => [device.id, device.state])];
      }, { timeout: 45_000 }).toEqual([participant.id, [[endpoint, "connected"]]]);
      await expect(away).toHaveCount(0, { timeout: 15_000 });
      await expect(control(member, "Turn on microphone")).toBeEnabled();
      await expect(host.getByTestId("tile")).toHaveCount(2);
    } finally {
      await closeAccounts(pages);
    }
  });
});
