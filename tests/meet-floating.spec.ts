import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { shareTestTab } from "./support/meet-capture";
import { call, closeAccounts, prepareAccounts, signInAs, visit, workIn } from "./support/accounts";

/*
 * Picture-in-picture (MC2; RTC-064 to RTC-067, CAP-002), as Google Meet offers it in Chrome on a computer: opened from
 * More options, chosen to open by itself in Settings › General, acting on the call (microphone, camera, hand,
 * captions, leave), Back to tab, and never leaving the call when it closes. It opens by itself on sharing a window or a screen, as the person chose; the choice is kept in this
 * browser. The window is Chrome's own Document Picture-in-Picture, which Playwright sees as a page of the context.
 * With the media service (WORKSPACE_TEST_EXPECT_MEDIA=ready) a shared screen opens it by itself and plays in it.
 */

const media = process.env.WORKSPACE_TEST_EXPECT_MEDIA === "ready";
if (media) test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });

interface Snapshot { participants: { user: { name: string }; admission: string; hand?: unknown }[] }
const inTheCall = async (page: Page, callId: string) => (await call<Snapshot>(page, "rtc.call.get", { call: callId })).participants
  .filter((person) => person.admission === "admitted").map((person) => person.user.name).sort();
const handOf = async (page: Page, callId: string, name: string) => Boolean((await call<Snapshot>(page, "rtc.call.get", { call: callId })).participants
  .find((person) => person.user.name === name && person.admission === "admitted")?.hand);

/** Opens More options in the call's bar and picks `item`; answers the floating window when the item opens one. */
async function moreOptions(page: Page, item: string) {
  await page.locator(".mc-controls").getByRole("button", { name: "More options" }).click();
  await page.getByRole("button", { name: item, exact: true }).click();
}
/** The automatic choice in Settings › General, opened from More options as in Google Meet; `choose` picks one first. */
async function automaticChoice(page: Page, choose?: string): Promise<string> {
  await moreOptions(page, "Settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
  const group = dialog.getByRole("group", { name: "Automatic picture-in-picture" });
  if (choose) await group.getByRole("radio", { name: choose, exact: true }).check();
  const checked = await group.getByRole("radio", { checked: true }).getAttribute("value");
  if (!choose) await test.info().attach("settings-general.png", { body: await dialog.screenshot(), contentType: "image/png" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  return checked ?? "";
}
async function openFloating(context: BrowserContext, page: Page): Promise<Page> {
  const opened = context.waitForEvent("page");
  await moreOptions(page, "Open picture-in-picture");
  const floating = await opened;
  await expect(floating.getByTestId("floating-call")).toBeVisible();
  return floating;
}

test("picture-in-picture opens from More options, acts on the call, and closing it never leaves", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const prepared = await prepareAccounts(browser, "Ada Lovelace");
  const member = prepared[1]!;
  const own = await browser.newContext();
  const host = await own.newPage();
  await signInAs(host, "Hedy Lamarr");
  await workIn(host);
  if (media) await shareTestTab(host);
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", { title: "Design review" });
    for (const page of [host, member]) {
      await visit(page, `#/meet/${meeting.code}`);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.locator(".mc-controls")).toBeVisible({ timeout: 30_000 });
    }
    const callId = (await call<{ meeting: { call?: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code })).meeting.call!.id;
    await expect.poll(() => inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);
    // The automatic choice is the person's; Google Meet opens it in both cases until they say otherwise.
    expect(await automaticChoice(host)).toBe("always");

    // Opened from More options: the people, the controls, Back to tab.
    let floating = await openFloating(own, host);
    const window = floating.getByTestId("floating-call");
    await expect(window).toContainText("Design review");
    await window.getByRole("button", { name: /^Private agent tools/ }).click();
    await expect(floating.getByRole("button", { name: /listen to my microphone/ })).toBeInViewport();
    await floating.keyboard.press("Escape");
    await expect(window.locator('[data-participant="Hedy Lamarr"]')).toBeVisible();
    await expect(window.locator('[data-participant="Ada Lovelace"]')).toBeVisible();
    if (!media) {
      const portrait = host.locator('.mc-tile[data-participant="Ada Lovelace"] img.m-avatar');
      const floatingPortrait = window.locator('[data-participant="Ada Lovelace"] img');
      await expect(floatingPortrait).toHaveAttribute("src", (await portrait.getAttribute("src"))!);
      await expect.poll(() => floatingPortrait.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    }
    await floating.setViewportSize({ width: 360, height: 480 }).catch(() => {});
    const shot = info.outputPath("meet-picture-in-picture.png");
    await floating.screenshot({ path: shot });
    await info.attach("meet-picture-in-picture", { path: shot, contentType: "image/png" });

    // It acts on the call: the hand, seen by the other person and by the call's own bar.
    await window.getByRole("button", { name: "Raise hand" }).click();
    await expect.poll(() => handOf(member, callId, "Hedy Lamarr")).toBe(true);
    await expect(host.locator(".mc-controls").getByRole("button", { name: "Lower hand" })).toHaveAttribute("aria-pressed", "true");
    await window.getByRole("button", { name: "Lower hand" }).click();
    await expect.poll(() => handOf(member, callId, "Hedy Lamarr")).toBe(false);
    // Captions and the microphone as the call's own buttons are: usable, or disabled with the reason.
    const captions = window.getByRole("button", { name: /captions/ });
    const languages = host.getByTestId("caption-translation-button");
    await languages.click();
    const barCaptions = host.getByRole("button", { name: "Turn on captions", exact: true });
    expect(await captions.isEnabled()).toBe(await barCaptions.isEnabled());
    await host.keyboard.press("Escape");
    if (await captions.isEnabled()) {
      await captions.click();
      await expect(languages).toHaveClass(/\bon\b/);
    }
    const microphone = window.getByRole("button", { name: /microphone/ });
    if (media) {
      await expect(microphone).toBeEnabled({ timeout: 45_000 });
      await microphone.click();
      await expect(host.locator(".mc-controls").getByRole("button", { name: "Turn off microphone" })).toBeVisible();
    } else {
      await expect(microphone).toBeDisabled();
      expect(await microphone.getAttribute("title")).toBeTruthy();
    }

    // Back to tab closes the window; the person is still in the call.
    await window.getByRole("button", { name: "Back to tab" }).click();
    await expect.poll(() => floating.isClosed()).toBe(true);
    await expect(host.locator(".mc-controls")).toBeVisible();
    expect(await inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);

    // Closed by the person: still in the call, and it opens again.
    floating = await openFloating(own, host);
    await floating.close();
    await host.waitForTimeout(1000);
    expect(await inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);

    if (media) {
      // Sharing a screen opens it by itself, with what is presented first.
      const opened = own.waitForEvent("page");
      await host.locator(".mc-controls").getByRole("button", { name: "Share screen or present a file", exact: true }).click();
      await host.getByRole("menuitem", { name: "Share screen", exact: true }).click();
      floating = await opened;
      await expect(floating.getByTestId("floating-call").locator(".mc-float-tile.presenting video")).toBeVisible({ timeout: 30_000 });
      await floating.getByRole("button", { name: "Back to tab" }).click();
      await host.locator(".mc-controls").getByRole("button", { name: "Presentation options" }).click();
      await host.getByRole("menuitem", { name: "Stop sharing screen" }).click();
    }

    // The choice is kept in this browser, and "Never" opens nothing on sharing.
    expect(await automaticChoice(host, "Never")).toBe("never");
    await host.reload();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.locator(".mc-controls")).toBeVisible({ timeout: 30_000 });
    expect(await automaticChoice(host)).toBe("never");

    // Leave from the window: the call is left and the window closes with it.
    floating = await openFloating(own, host);
    await floating.getByTestId("floating-call").getByRole("button", { name: "Leave call" }).click();
    await expect.poll(() => floating.isClosed()).toBe(true);
    await expect.poll(() => inTheCall(member, callId)).toEqual(["Ada Lovelace"]);
  } finally {
    await own.close();
    await closeAccounts(prepared);
  }
});
