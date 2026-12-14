import { expect, test, type Locator, type Page } from "@playwright/test";
import { call, closeAccounts, make, PAGE, prepareAccounts, remove, signInAs, visit, workIn } from "./support/accounts";

/*
 * The call that stays (MC1; RTC-063, CAP-003). The person in a meeting opens a Doc in the same tab: the call goes on,
 * docked at the foot of the page, and its microphone, camera, hand, Leave and Back to meeting act on it. The tab is in
 * one call at a time, and another tab of the browser does not join a second. Without the media service the call has
 * no media, and the docked microphone and camera say why; with it (WORKSPACE_TEST_EXPECT_MEDIA=ready) they work.
 */

const media = process.env.WORKSPACE_TEST_EXPECT_MEDIA === "ready";
if (media) test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });

/** Moves within the tab, as a link does: the page is not loaded again. */
const go = (page: Page, route: string) => page.evaluate((hash) => { location.hash = hash; }, route);

interface Snapshot { participants: { id: string; user: { name: string }; admission: string; hand?: unknown }[] }
/** Who is in the call now, by the server's word. */
const inTheCall = async (page: Page, callId: string) => (await call<Snapshot>(page, "rtc.call.get", { call: callId })).participants
  .filter((person) => person.admission === "admitted").map((person) => person.user.name).sort();
const handOf = async (page: Page, callId: string, name: string) => Boolean((await call<Snapshot>(page, "rtc.call.get", { call: callId })).participants
  .find((person) => person.user.name === name && person.admission === "admitted")?.hand);
/** The loudest moment of what the page plays of the others, listened to for a while; nothing played is 0 (as meet-media.spec.ts). */
const loudest = (page: Page): Promise<number> => page.evaluate(async () => {
  const streams = [...document.querySelectorAll("audio")].map((element) => element.srcObject).filter((stream): stream is MediaStream => stream instanceof MediaStream);
  if (!streams.length) return 0;
  const context = new AudioContext();
  await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  const analyser = context.createAnalyser();
  for (const stream of streams) context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let peak = 0;
  for (const until = performance.now() + 2500; performance.now() < until;) {
    analyser.getFloatTimeDomainData(samples);
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await context.close();
  return peak;
});
const box = async (target: Locator) => { const size = (await target.boundingBox())!; return [Math.round(size.width), Math.round(size.height)]; };
const style = (target: Locator, property: string) => target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

test("the call stays while the person opens a Doc, the docked call acts on it, and a tab is in one call at a time", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const prepared = await prepareAccounts(browser, "Ada Lovelace");
  const member = prepared[1]!;
  // Hedy's tab in a browser of its own, where a second tab can be opened beside it.
  const own = await browser.newContext();
  const host = await own.newPage();
  await signInAs(host, "Hedy Lamarr");
  await workIn(host);
  const pages = [host, member];
  const doc = await make(host, "doc", `Notes beside the call ${Date.now()}`);
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", { title: "Weekly sync" });
    for (const page of pages) {
      await visit(page, `#/meet/${meeting.code}`);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.locator(".mc-controls")).toBeVisible({ timeout: 30_000 });
    }
    const callId = (await call<{ meeting: { call?: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code })).meeting.call!.id;
    await expect.poll(() => inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);

    // In the call: the hand is raised, and captions are as the person left them.
    const bar = host.locator(".mc-controls");
    await bar.getByRole("button", { name: "Raise hand" }).click();
    await expect(bar.getByRole("button", { name: "Lower hand" })).toHaveAttribute("aria-pressed", "true");
    const languages = bar.getByRole("button", { name: "Captions and translation" });
    await languages.click();
    const captions = bar.getByRole("button", { name: /^Turn (on|off) captions$/ });
    if (await captions.isEnabled()) {
      await captions.click();
      await languages.click();
      await expect(captions).toHaveAttribute("aria-pressed", "true");
    }
    const captionsBefore = await captions.getAttribute("aria-pressed");
    await host.keyboard.press("Escape");

    // A Doc opened in the same tab: the call goes on, docked, and the others still see the person in it.
    await go(host, `#/file/${doc}`);
    await expect(host.locator(".editor-shell")).toBeVisible({ timeout: 60_000 });
    const dock = host.getByRole("region", { name: "Your call" });
    await expect(dock).toBeVisible();
    await expect(dock).toContainText("Weekly sync");
    await expect(host.locator(".mc")).toBeHidden();
    await host.waitForTimeout(4000);
    expect(await inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);
    await expect(dock.getByRole("button", { name: "Lower hand" })).toHaveAttribute("aria-pressed", "true");
    if (media) {
      // The call is still heard on the Doc: the other person's microphone plays in this tab (Chrome's stand-in beeps).
      await member.locator(".mc-controls").getByRole("button", { name: "Turn on microphone" }).click();
      await expect.poll(() => loudest(host), { timeout: 45_000, intervals: [500] }).toBeGreaterThan(0.01);
    }

    // The dock by Material 3's components (docs/ui/meet.md, "The call while elsewhere").
    expect(await box(dock)).toEqual([expect.any(Number), 64]);
    expect(await style(dock, "border-radius")).toBe("16px");
    expect(await box(dock.getByRole("button", { name: "Lower hand" }))).toEqual([40, 40]);
    expect(await box(dock.getByRole("button", { name: "Leave call" }))).toEqual([56, 40]);
    expect(await style(dock.getByRole("button", { name: "Leave call" }), "border-top-left-radius")).toBe("20px");
    expect((await box(dock.getByRole("link", { name: "Back to meeting" })))[1]).toBe(40);
    const shot = info.outputPath("meet-docked-call.png");
    await host.screenshot({ path: shot });
    await info.attach("meet-docked-call", { path: shot, contentType: "image/png" });

    // The docked call acts on the call: the hand, and the microphone where the call has media.
    await dock.getByRole("button", { name: "Lower hand" }).click();
    await expect(dock.getByRole("button", { name: "Raise hand" })).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => handOf(member, callId, "Hedy Lamarr")).toBe(false);
    await dock.getByRole("button", { name: "Raise hand" }).click();
    await expect.poll(() => handOf(member, callId, "Hedy Lamarr")).toBe(true);
    const microphone = dock.getByRole("button", { name: /microphone/ });
    if (media) {
      await expect(microphone).toBeEnabled({ timeout: 45_000 });
      await expect(microphone).toHaveAccessibleName("Turn on microphone");
      await microphone.click();
      await expect(dock.getByRole("button", { name: "Turn off microphone" })).toBeVisible();
      await dock.getByRole("button", { name: "Turn off microphone" }).click();
      await expect(dock.getByRole("button", { name: "Turn on microphone" })).toBeVisible();
    } else {
      // Without media nothing is shown as working that does not: the control is off and says why (RTC-017).
      await expect(microphone).toBeDisabled();
      expect(await microphone.getAttribute("title")).toBeTruthy();
    }

    // Another tab of the same browser does not join a second time.
    const second = await host.context().newPage();
    await second.goto(`${PAGE}/#/meet/${meeting.code}`);
    await expect(second.getByRole("status").filter({ hasText: "You're in a call in another tab of this browser." })).toBeVisible({ timeout: 30_000 });
    await expect(second.getByRole("button", { name: "Join now" })).toBeDisabled();
    await second.close();

    // The page of another meeting in this tab offers the way back rather than a second call.
    const { meeting: other } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await go(host, `#/meet/${other.code}`);
    const elsewhere = host.getByRole("region", { name: "You're in another call" });
    await expect(elsewhere).toBeVisible();
    await expect(host.getByRole("button", { name: "Join now" })).toHaveCount(0);
    await expect(dock).toBeVisible();

    // Back to meeting: the call as it was, with the hand and captions as they were.
    await elsewhere.getByRole("link", { name: "Back to meeting" }).click();
    await expect(host.locator(".mc")).toBeVisible();
    await expect(dock).toHaveCount(0);
    await expect(bar.getByRole("button", { name: "Lower hand" })).toHaveAttribute("aria-pressed", "true");
    await languages.click();
    expect(await captions.getAttribute("aria-pressed")).toBe(captionsBefore);
    await host.keyboard.press("Escape");
    expect(await inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);

    // Leave from the dock: the call is left and nothing is left of it on the page.
    await go(host, `#/file/${doc}`);
    await expect(dock).toBeVisible();
    await dock.getByRole("button", { name: "Leave call" }).click();
    await expect(dock).toHaveCount(0);
    await expect.poll(() => inTheCall(member, callId)).toEqual(["Ada Lovelace"]);
    await expect(host.locator(".editor-shell")).toBeVisible();

    // A tab no longer in a call lets another one join.
    const again = await host.context().newPage();
    await again.goto(`${PAGE}/#/meet/${meeting.code}`);
    await expect(again.getByRole("button", { name: "Join now" })).toBeEnabled({ timeout: 30_000 });
    await again.close();
  } finally {
    await remove(host, doc).catch(() => {});
    await own.close();
    await closeAccounts(prepared);
  }
});

test("a reload rejoins the meeting as before, once", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    for (const page of pages) {
      await visit(page, `#/meet/${meeting.code}`);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.locator(".mc-controls")).toBeVisible({ timeout: 30_000 });
    }
    const callId = (await call<{ meeting: { call?: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code })).meeting.call!.id;
    await host.reload();
    // The tab that went away said so: the reloaded one is not told it is in a call elsewhere.
    await expect(host.getByRole("button", { name: "Join now" })).toBeEnabled({ timeout: 30_000 });
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.locator(".mc-controls")).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => inTheCall(member, callId)).toEqual(["Ada Lovelace", "Hedy Lamarr"]);
  } finally {
    await closeAccounts(pages);
  }
});
