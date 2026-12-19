import { expect, test, type Locator, type Page } from "@playwright/test";
import { made, shareTestTab, watchCapture, type Recorded, type Signaled } from "./support/meet-capture";
import { call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * Calls with real media (R3): two browser contexts, Chrome's stand-in camera and microphone, and the media service
 * (services/media, on mediasoup) running beside the workspace, so that a real DTLS handshake happens and real packets
 * are forwarded. RAT-07 (the forged unmute), RAT-33 (the running call) and RAT-34 (the page on a phone), as far as a
 * browser shows them.
 *
 * They need what the default test servers do not have, and skip without it:
 * - the media service: `node --experimental-strip-types services/media/main.ts`, with WORKSPACE_RTC_MEDIA_SECRET and
 *   an address this machine's browsers reach (WORKSPACE_RTC_LISTEN_IP=127.0.0.1);
 * - the workspace servers started with WORKSPACE_RTC_MEDIA_URL, the same WORKSPACE_RTC_MEDIA_SECRET and a
 *   WORKSPACE_RTC_GRANT_KEY (playwright.config.ts hands the environment on to them);
 * - the page's server forwarding the signaling WebSocket (`/workspace-api/rtc/signaling`, in vite.config.ts);
 * - WORKSPACE_TEST_EXPECT_MEDIA=ready, which says all of that is there, as WORKSPACE_TEST_EXPECT_COVERS does for covers.
 */
test.skip(process.env.WORKSPACE_TEST_EXPECT_MEDIA !== "ready",
  "Needs the media service beside the workspace: start services/media, give the workspace WORKSPACE_RTC_MEDIA_URL, and set WORKSPACE_TEST_EXPECT_MEDIA=ready.");
// Chrome's own stand-ins for a camera and a microphone, the prompt answered, and sound a test may listen to.
test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream=fps=30", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] } });
// A call with media takes its time: two sign-ins, two joins, ICE and DTLS, and Chrome's microphone beeps once a second.
test.setTimeout(180_000);

interface Capture { kind: string; facing?: string; state: string }
/** What this page's client asked about its producers, in order: `producer.pause <id>`. */
const asked = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { signaled: Signaled }).signaled
  .flatMap((entry) => entry.sent?.method.startsWith("producer.") && entry.sent.payload.producer ? [`${entry.sent.method} ${entry.sent.payload.producer}`] : []));
/** Every capture the page asked for since it loaded: what it was, which way a camera faced, and whether it is still open. */
const captures = (page: Page): Promise<Capture[]> => page.evaluate(() => (window as unknown as { recorded: Recorded }).recorded.map((entry) => {
  const video = entry.constraints.video;
  return { kind: entry.tracks[0]?.kind ?? "", state: entry.tracks[0]?.readyState ?? "", ...(video && typeof video === "object" && video.facingMode ? { facing: String(video.facingMode) } : {}) };
}));
/** The browser's own word on a captured track, as when a phone suspends capture in the background. */
const browserSays = (page: Page, index: number, type: "mute" | "unmute") => page.evaluate(([at, event]) => {
  (window as unknown as { recorded: Recorded }).recorded[at as number].tracks[0].dispatchEvent(new Event(event as string));
}, [index, type] as const);

const tile = (page: Page, name: string) => page.locator(`[data-testid="tile"][data-participant="${name}"]`);
const control = (page: Page, name: string) => page.locator(".mc-controls").getByRole("button", { name, exact: true });
/** The call's media is set up: the line that says what it is doing is gone. With no media service it never goes. */
const live = (page: Page) => expect(page.locator(".mc-media-notice")).toHaveCount(0, { timeout: 45_000 });

/** A video that is arriving: it has a size, and its frames go on. */
async function plays(video: Locator) {
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth), { timeout: 45_000 }).toBeGreaterThan(0);
  const frames = () => video.evaluate((element: HTMLVideoElement) => element.getVideoPlaybackQuality().totalVideoFrames);
  const before = await frames();
  await expect.poll(frames, { timeout: 20_000 }).toBeGreaterThan(before);
}
/** The loudest moment of what the page plays of the others, listened to for a while. Nothing played is 0. */
const loudest = (page: Page, milliseconds = 2500): Promise<number> => page.evaluate(async (listenFor) => {
  const streams = [...document.querySelectorAll("audio")].map((element) => element.srcObject).filter((stream): stream is MediaStream => stream instanceof MediaStream);
  if (!streams.length) return 0;
  const context = new AudioContext();
  await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, 1000))]);
  const analyser = context.createAnalyser();
  for (const stream of streams) context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let peak = 0;
  for (const until = performance.now() + listenFor; performance.now() < until;) {
    analyser.getFloatTimeDomainData(samples);
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await context.close();
  return peak;
}, milliseconds);
/** Chrome's stand-in microphone beeps about once a second: it is heard when a beep got through. */
const hears = (page: Page) => expect.poll(() => loudest(page), { timeout: 45_000, intervals: [500] }).toBeGreaterThan(0.01);

interface Snapshot { participants: { id: string; user: { name: string }; endpoints: { id: string }[] }[] }
/** What is open of what the page captured, in an order that does not depend on which device answered first. */
const open = (page: Page) => captures(page).then((list) => list.map((entry) => `${entry.kind} ${entry.state}`).sort());
const endpointOf = (page: Page) => page.evaluate(() => {
  const entry = Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint."));
  if (!entry) throw new Error("Missing meeting endpoint");
  return JSON.parse(entry[1]) as { call: string; endpoint: string };
});

test("two people see and hear each other, share a screen, and devices open only by their own act (RAT-33)", { tag: "@RAT-32" }, async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    await watchCapture(host, PAGE, "open-workspace.rtc.v1");
    await watchCapture(member, PAGE);
    await shareTestTab(host);
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});

    // The host turns both on before joining, which is the act that opens them in the call (RTC-010).
    await visit(host, `#/meet/${meeting.code}`);
    await expect(host.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    expect(await captures(host), "loading the page opens no device").toEqual([]);
    // What the lobby does not build yet says so (RTC-057).
    await host.getByRole("button", { name: "Other ways to join" }).click();
    const present = host.getByRole("menuitem", { name: /Present/ });
    await expect(present).toBeDisabled();
    await expect(present).toContainText("Join first: a screen is shared from the call's controls.");
    await host.keyboard.press("Escape");
    await host.getByRole("button", { name: "Turn on microphone" }).click();
    await host.getByRole("button", { name: "Turn on camera" }).click();
    await expect(host.locator("video.mg-self")).toBeVisible();
    await expect.poll(() => captures(host).then((list) => list.length)).toBe(2);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(tile(host, "Hedy Lamarr")).toBeVisible();
    await live(host);
    await expect(control(host, "Turn off microphone")).toBeEnabled();
    await expect(control(host, "Turn off camera")).toBeEnabled();
    await plays(tile(host, "Hedy Lamarr").locator("video.mirror"));
    // The lobby's preview was closed when it left; the call opened its own.
    await expect.poll(() => open(host)).toEqual(["audio ended", "audio live", "video ended", "video live"]);

    // The member joins with everything off: nothing is asked of the browser, and the call is seen and heard.
    await visit(member, `#/meet/${meeting.code}`);
    const speakers = member.getByRole("combobox", { name: "Speakers" });
    await expect(speakers).toBeEnabled();
    const [output] = await speakers.selectOption({ index: await speakers.locator("option").count() - 1 });
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    await live(member);
    expect(await captures(member)).toEqual([]);
    await plays(tile(member, "Hedy Lamarr").locator("video"));
    const incoming = tile(member, "Hedy Lamarr").locator("video");
    await expect(incoming).not.toHaveClass(/mirror/);
    // A temporary receiver interruption hides stale video without releasing the remote track or the microphone.
    await incoming.evaluate(video => video.dispatchEvent(new Event("waiting")));
    await expect(incoming).toBeHidden();
    await hears(member);
    await expect.poll(() => member.locator("audio").evaluateAll((players, id) =>
      players.some(player => player instanceof HTMLAudioElement && player.sinkId === id && !player.paused), output)).toBe(true);
    await incoming.evaluate(video => video.dispatchEvent(new Event("playing")));
    await expect(incoming).toBeVisible();
    await plays(incoming);
    expect(await captures(member)).toEqual([]);
    await hears(member);
    for (const [page, version] of [[host, 1], [member, 2]] as const) {
      const versions = await page.evaluate(() => {
        const frames = (window as unknown as { signaled: { got?: { version: number }; sent?: { version: number } }[] }).signaled;
        return { sent: [...new Set(frames.flatMap(frame => frame.sent ? [frame.sent.version] : []))],
          received: [...new Set(frames.flatMap(frame => frame.got ? [frame.got.version] : []))] };
      });
      expect(versions).toEqual({ sent: [version], received: [version] });
    }
    await expect(tile(member, "Hedy Lamarr").getByRole("img", { name: "Microphone off" })).toHaveCount(0);
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toBeVisible();
    await expect(tile(host, "Ada Lovelace").locator("video")).toHaveCount(0);

    // The stage and the bar, by the values measured from Google Meet (docs/ui/meet.md).
    const box = async (button: Locator) => { const size = (await button.boundingBox())!; return [Math.round(size.width), Math.round(size.height)]; };
    const style = (target: Locator, property: string) => target.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);
    // The settings and mute buttons share one 88px control without overlapping (R4).
    const settings = control(member, "Audio settings");
    const mute = control(member, "Turn on microphone");
    const audioGroup = member.locator(".mc-controls .mc-group").filter({ has: member.getByRole("button", { name: "Audio settings", exact: true }) });
    expect(await box(audioGroup)).toEqual([88, 48]);
    expect(await box(settings)).toEqual([40, 48]);
    expect(await box(mute)).toEqual([48, 48]);
    const left = (await settings.boundingBox())!;
    const right = (await mute.boundingBox())!;
    expect(left.x + left.width).toBe(right.x);
    expect(await style(control(member, "Audio settings"), "background-color")).toBe("rgb(40, 42, 44)");
    expect(await box(control(member, "Share screen or present a file"))).toEqual([56, 48]);
    expect(await box(control(member, "Leave call"))).toEqual([72, 48]);
    expect(await style(control(member, "Leave call"), "background-color")).toBe("rgb(219, 55, 45)");
    expect(await style(control(member, "Raise hand"), "background-color")).toBe("rgb(51, 53, 55)");
    expect(await style(member.locator(".mc"), "background-color")).toBe("rgb(19, 19, 20)");
    expect(await style(tile(member, "Hedy Lamarr"), "border-radius")).toBe("24px");

    // Pressing a control is the other act that opens a device.
    await control(member, "Turn on microphone").click();
    await expect(control(member, "Turn off microphone")).toBeEnabled();
    await control(member, "Turn on camera").click();
    await expect(control(member, "Turn off camera")).toBeEnabled();
    await hears(host);
    await plays(tile(host, "Ada Lovelace").locator("video"));
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toHaveCount(0);
    expect(await open(member)).toEqual(["audio live", "video live"]);

    // Muting pauses the microphone and keeps it open; unmuting asks the browser for nothing.
    await control(member, "Turn off microphone").click();
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toBeVisible();
    await expect(tile(member, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toBeVisible();
    await control(member, "Turn on microphone").click();
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toHaveCount(0);
    expect(await open(member)).toEqual(["audio live", "video live"]);
    // Turning the camera off closes it: its light goes out, and the others see the person's picture again.
    await control(member, "Turn off camera").click();
    await expect(tile(host, "Ada Lovelace").locator("video")).toHaveCount(0);
    await expect(tile(member, "Ada Lovelace").locator("video")).toHaveCount(0);
    await expect.poll(() => open(member)).toEqual(["audio live", "video ended"]);

    // The host presents: the screen takes the stage on both sides, and the people stand beside it.
    await control(host, "Share screen or present a file").click();
    await expect(host.getByRole("menuitem", { name: "Present a file" })).toBeVisible();
    await expect(host.locator("html")).not.toHaveAttribute("data-shared", "live");
    await host.getByRole("menuitem", { name: "Share screen", exact: true }).click();
    await expect(host.locator(".mc-sharing")).toContainText("You are presenting");
    const screen = member.getByTestId("screen");
    await expect(screen).toContainText("Hedy Lamarr (presentation)");
    await plays(screen.locator("video"));
    await expect(member.locator(".mc-strip").getByTestId("tile")).toHaveCount(2);
    expect(await style(screen, "border-radius")).toBe("8px");
    expect(await style(control(host, "Presentation options"), "background-color")).toBe("rgb(168, 199, 250)");
    await host.locator(".mc-sharing").getByRole("button", { name: "Stop presenting" }).click();
    await expect(member.getByTestId("screen")).toHaveCount(0);
    await expect(host.getByTestId("screen")).toHaveCount(0);
    await expect(host.locator("html")).toHaveAttribute("data-shared", "stopped");

    // Leaving closes everything this device had open.
    await control(member, "Leave call").click();
    await expect(member.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect.poll(() => open(member)).toEqual(["audio ended", "video ended"]);
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await expect(host.locator("audio")).toHaveCount(0);
    await control(host, "Leave call").click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect.poll(() => open(host)).toEqual(["audio ended", "audio ended", "video ended", "video ended"]);
  } finally { await closeAccounts(pages); }
});

test("what a host stopped is silent for everyone, comes back only by the person's own act, and a forged unmute is refused (RAT-07)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    for (const page of pages) await watchCapture(page, PAGE);
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    const stage = host.waitForRequest(request => request.url().endsWith("/capabilities/rtc.call.get") &&
      request.method() === "POST" && request.postDataJSON().stage === true);
    await host.getByRole("button", { name: "Join now" }).click();
    await stage;
    await live(host);
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    await live(member);
    await control(member, "Turn on microphone").click();
    await hears(host);
    const [first] = await made(member);
    expect(first.source).toBe("microphone");

    // The host stops it: the track is gone at the media service, the page stops capturing, and both sides say so.
    const stoppedLine = member.getByText("A host turned off your microphone or camera. You can turn it on again where the call's rules allow.");
    const full = host.waitForRequest(request => request.url().endsWith("/capabilities/rtc.call.get") &&
      request.method() === "POST" && request.postDataJSON().stage === undefined);
    await host.getByRole("button", { name: "People", exact: true }).click();
    await full;
    await host.getByRole("button", { name: "Turn off Ada Lovelace's microphone" }).click();
    await expect(host.locator("audio")).toHaveCount(0);
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toBeVisible();
    await expect(stoppedLine).toBeVisible();
    await expect(control(member, "Turn on microphone")).toBeEnabled();
    await expect.poll(() => open(member)).toEqual(["audio ended"]);
    expect(await loudest(host)).toBe(0);
    // Nothing opens the microphone again by itself, and the host has no control that would.
    await expect(host.getByRole("button", { name: /Turn on Ada Lovelace/ })).toHaveCount(0);
    expect((await captures(member)).length).toBe(1);

    // The rules allow it, so the person's own press turns it on again: a new capture and a new track.
    await control(member, "Turn on microphone").click();
    await expect(control(member, "Turn off microphone")).toBeEnabled();
    await hears(host);
    await expect(stoppedLine).toHaveCount(0);
    const second = (await made(member))[1];
    expect(second.id).not.toBe(first.id);
    expect(await open(member)).toEqual(["audio ended", "audio live"]);

    // The host lets only hosts turn their microphone on: the member's is closed, and its control says why it is disabled.
    await host.getByRole("button", { name: "Host controls", exact: true }).click();
    await host.getByRole("switch", { name: "Turn on their microphone" }).click();
    await expect(host.locator("audio")).toHaveCount(0);
    const disabled = control(member, "Turn on microphone");
    await expect(disabled).toBeDisabled();
    // The shared tooltip suppresses the native title only while the pointer is over the control.
    const reason = "The call's rules do not let you turn this on.";
    await member.mouse.move(0, 0);
    await disabled.hover();
    await expect(member.getByRole("tooltip")).toHaveText(reason);
    await member.mouse.move(0, 0);
    await expect(disabled).toHaveAttribute("title", reason);
    await expect.poll(() => open(member)).toEqual(["audio ended", "audio ended"]);

    // A forged client: the member's own session, their cached producer, and their sending transport, which is still
    // connected to the media service. Resuming the stopped track and publishing a new one are both refused.
    const { endpoint } = await endpointOf(member);
    const forged = await member.evaluate(async ({ code, device, cached }) => {
      const answer = await fetch(`/workspace-api/capabilities/meet.session.join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, endpoint: device }) });
      const { join } = await answer.json() as { join: { grant: string; signaling: string; call: { id: string; mediaEpoch: number } } };
      const socket = new WebSocket(`ws://${location.host}${join.signaling}`, ["open-workspace.rtc.v1"]);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      let sent = 0;
      type Tracks = { own: { transports: { id: string; direction: string }[] }; producers: unknown[] };
      type Answer = { requestId?: string; result?: Tracks & { snapshot?: Tracks }; error?: { code: string; reason?: string } };
      const ask = (method: string, payload: object) => new Promise<Answer>((resolve) => {
        const requestId = `forged-${++sent}`;
        const listen = (event: MessageEvent) => {
          const message = JSON.parse(String(event.data)) as Answer;
          if (message.requestId !== requestId) return;
          socket.removeEventListener("message", listen);
          resolve(message);
        };
        socket.addEventListener("message", listen);
        socket.send(JSON.stringify({ version: 1, requestId, operationId: requestId, callId: join.call.id, endpointId: device, mediaEpoch: join.call.mediaEpoch, method, payload }));
      });
      const opened = await ask("session.open", { grant: join.grant, resume: true });
      const transport = opened.result?.own.transports.find((entry) => entry.direction === "send");
      const resumed = await ask("producer.resume", { producer: cached });
      const created = await ask("producer.create", { transport: transport?.id ?? "none", source: "microphone", rtpParameters: { codecs: [], encodings: [] } });
      // What the call's media is after that, as the server lists it.
      const after = await ask("session.sync", {});
      socket.close();
      return { opened: !!opened.result, transport: !!transport, resumed: resumed.error?.code, created: created.error?.code, tracks: after.result?.snapshot?.producers.length };
    }, { code: meeting.code, device: endpoint, cached: second.id });
    // Nothing came of it: both are refused, the server lists no track, and the host hears nothing.
    expect(forged).toEqual({ opened: true, transport: true, resumed: "not_found", created: "forbidden", tracks: 0 });
    await expect(host.locator("audio")).toHaveCount(0);
    expect(await loudest(host)).toBe(0);
    await expect(tile(host, "Ada Lovelace").getByRole("img", { name: "Microphone off" })).toBeVisible();
    // The forged session took the device's place, so the page's own session is over, and says so.
    await expect(member.locator(".mc-media-notice")).toHaveText("Audio and video ended for this device. Leave and join again to continue.");

    // The last participant leaves directly.
    await control(member, "Leave call").click();
    await expect(member.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("a phone joins with its camera, turns to the other one, is turned, and comes back from the background as the same participant (RAT-34)", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [phone, other] = pages;
  try {
    const device = await phone.context().newCDPSession(phone);
    await device.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await phone.setViewportSize({ width: 390, height: 844 });
    for (const page of pages) await watchCapture(page, PAGE);
    const { meeting } = await call<{ meeting: { code: string } }>(phone, "meet.meeting.create", {});
    await visit(phone, `#/meet/${meeting.code}`);
    await expect(phone.locator(".meet-phone")).toBeVisible();
    await phone.getByRole("button", { name: "Turn on camera" }).click();
    await expect(phone.locator("video.mg-self")).toBeVisible();
    await phone.getByRole("button", { name: "Join now" }).click();
    await live(phone);
    // The front camera, as chosen before joining, shown as in a mirror.
    await plays(tile(phone, "Hedy Lamarr").locator("video.mirror"));
    await expect.poll(() => captures(phone).then((list) => list.map((entry) => [entry.facing, entry.state]))).toEqual([["user", "ended"], ["user", "live"]]);

    await visit(other, `#/meet/${meeting.code}`);
    await other.getByRole("button", { name: "Join now" }).click();
    await expect(other.getByTestId("tile")).toHaveCount(2);
    await live(other);
    const seen = tile(other, "Hedy Lamarr").locator("video");
    await plays(seen);
    const [camera] = await made(phone);
    expect(camera.source).toBe("camera");

    // The other camera: the first is closed before the second is opened, and it goes out through the same producer.
    await control(phone, "Switch camera").click();
    await expect.poll(() => captures(phone).then((list) => list.map((entry) => [entry.facing, entry.state]))).toEqual([["user", "ended"], ["user", "ended"], ["environment", "live"]]);
    await expect(tile(phone, "Hedy Lamarr").locator("video")).not.toHaveClass(/mirror/);
    await plays(seen);
    expect(await made(phone)).toEqual([camera]);

    // The phone is turned: the phone's part stays, and the picture goes on.
    await phone.setViewportSize({ width: 844, height: 390 });
    await expect(phone.locator(".meet-phone")).toBeVisible();
    await plays(seen);
    await phone.setViewportSize({ width: 390, height: 844 });

    // The browser stops delivering the camera, as in the background: it is said, and the others see no frozen picture.
    await browserSays(phone, 2, "mute");
    await expect(phone.getByText("The camera is paused.")).toBeVisible();
    await expect(tile(phone, "Hedy Lamarr").locator("video")).toHaveCount(0);
    await expect(seen).toHaveCount(0);
    expect(await asked(phone)).toEqual([`producer.pause ${camera.id}`]);
    await browserSays(phone, 2, "unmute");
    await expect(phone.getByText("The camera is paused.")).toHaveCount(0);
    await plays(tile(other, "Hedy Lamarr").locator("video"));
    expect(await asked(phone)).toEqual([`producer.pause ${camera.id}`, `producer.resume ${camera.id}`]);

    // The page is frozen and comes back: the same endpoint, one participant each, and the picture goes on.
    const before = await endpointOf(phone);
    await device.send("Page.setWebLifecycleState", { state: "frozen" });
    await device.send("Page.setWebLifecycleState", { state: "active" });
    await live(phone);
    await plays(tile(other, "Hedy Lamarr").locator("video"));
    expect(await endpointOf(phone)).toEqual(before);
    const snapshot = await call<Snapshot>(phone, "rtc.call.get", { call: before.call });
    expect(snapshot.participants.map((person) => [person.user.name, person.endpoints.length]).sort()).toEqual([["Ada Lovelace", 1], ["Hedy Lamarr", 1]]);
    expect(snapshot.participants.find((person) => person.user.name === "Hedy Lamarr")!.endpoints[0].id).toBe(before.endpoint);

    // Every call control fits inside the 390px phone viewport without horizontal overflow.
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    for (const button of await phone.locator(".mc-controls button").all()) {
      const box = (await button.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await control(phone, "Leave call").click();
    await phone.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "Just leave" }).click();
    await expect(phone.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect.poll(() => captures(phone).then((list) => list.map((entry) => entry.state))).toEqual(["ended", "ended", "ended"]);
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally { await closeAccounts(pages); }
});

test("a slow main camera yields secondary tiles while speech and presentation keep playing", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [host, viewer, second] = pages;
  try {
    for (const page of pages) await watchCapture(page, PAGE);
    await shareTestTab(host);
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", { access: "trusted" });
    for (const page of pages) {
      await visit(page, `#/meet/${meeting.code}`);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByTestId("tile")).toHaveCount(pages.indexOf(page) + 1);
      await live(page);
    }
    await control(host, "Turn on microphone").click();
    await control(host, "Turn on camera").click();
    const primary = tile(viewer, "Hedy Lamarr").locator("video");
    const secondary = tile(viewer, "Grace Hopper").locator("video");
    await plays(primary);
    await control(second, "Turn on camera").click();
    await plays(secondary);
    await control(host, "Share screen or present a file").click();
    await host.getByRole("menuitem", { name: "Share screen", exact: true }).click();
    const screen = viewer.getByTestId("screen").locator("video");
    await plays(screen);
    // Keep the input HD. Chrome may downscale the delivered video under CPU pressure.
    // Establish actual motion at the receiver before slowing the source.
    const cameraHeight = await host.evaluate(() => {
      const tracks = (window as unknown as { recorded: Recorded }).recorded.flatMap(item => item.tracks);
      return tracks.find(track => track.kind === "video" && track.readyState === "live")?.getSettings().height;
    });
    expect(cameraHeight).toBe(720);
    const smooth = () => expect.poll(() => primary.evaluate(async (video: HTMLVideoElement) => {
      const presented = () => {
        const quality = video.getVideoPlaybackQuality();
        return quality.totalVideoFrames - quality.droppedVideoFrames;
      };
      const start = performance.now(), before = presented();
      await new Promise(resolve => setTimeout(resolve, 2000));
      return 1000 * (presented() - before) / (performance.now() - start);
    }), { timeout: 20_000 }).toBeGreaterThanOrEqual(20);
    await smooth();
    await hears(viewer);
    const cameras = await made(second);
    // Change the real synthetic source cadence. The receiving browser samples its own native counters.
    const cadence = (fps: number) => host.evaluate(async rate => {
      const tracks = (window as unknown as { recorded: Recorded }).recorded.flatMap(item => item.tracks);
      const camera = tracks.find(track => track.kind === "video" && track.readyState === "live")!;
      await camera.applyConstraints({ width: 1280, height: 720, frameRate: { max: rate, ideal: rate } });
    }, fps);
    await cadence(5);
    await expect(secondary).toHaveCount(0, { timeout: 15_000 });
    await expect(tile(viewer, "Grace Hopper")).toBeVisible();
    await plays(primary);
    await plays(screen);
    await hears(viewer);
    await cadence(30);
    await smooth();
    await plays(secondary);
    await plays(screen);
    expect(await made(second)).toEqual(cameras);
    expect(await captures(viewer)).toEqual([]);
  } finally { await closeAccounts(pages); }
});

test("camera backgrounds reach the other participant and reuse one capture (RTC-010, RAT-33)", async ({ browser }) => {
  const seconds = Number(process.env.MEET_BACKGROUND_SECONDS ?? 0);
  test.setTimeout(180_000 + seconds * 5000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const cores = Number(process.env.MEET_BACKGROUND_CORES ?? 0);
    if (cores) {
      const cdp = await host.context().newCDPSession(host);
      await cdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: cores });
    }
    await watchCapture(host, PAGE);
    const assets: string[] = [];
    const photos: string[] = [];
    host.context().on("request", request => {
      if (/\.(tflite|wasm)$/.test(request.url())) assets.push(request.url());
      if (/\/meet-[a-z]+-.*\.webp$/.test(request.url())) photos.push(request.url());
    });
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    const panel = host.getByRole("complementary", { name: "Backgrounds and effects" });
    const show = host.getByRole("button", { name: "Backgrounds and effects", exact: true });
    const option = (name: string) => panel.getByRole("button", { name, exact: true });
    const ready = () => expect(panel).toHaveAttribute("data-effect-status", cores && cores <= 4 ? /reduced/ : /ready|reduced/, { timeout: 25_000 });
    await expect(show).toBeVisible();
    expect(photos).toEqual([]);
    await show.click();
    const thumbnails = panel.locator(".mefx-photos img");
    await expect(thumbnails).toHaveCount(12);
    await expect.poll(() => thumbnails.first().evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([256, 144]);
    expect(photos.every(url => url.includes("-thumb-"))).toBe(true);
    await option("Slightly blur background").click();
    expect(await captures(host)).toEqual([]);
    expect(assets).toEqual([]);
    await option("Close").click();
    await host.getByRole("button", { name: "Turn on camera" }).click();
    await show.click();
    await ready();
    await plays(panel.locator("video"));
    await test.info().attach("backgrounds-lobby.png", { body: await host.screenshot(), contentType: "image/png" });
    expect(assets.filter(url => url.endsWith(".tflite"))).toHaveLength(1);
    expect(assets.filter(url => url.endsWith(".wasm"))).toHaveLength(1);
    expect(assets.every(url => url.startsWith(PAGE))).toBe(true);
    await option("Close").click();
    await host.getByRole("button", { name: "Turn on microphone" }).click();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(tile(host, "Hedy Lamarr")).toBeVisible();
    await live(host);
    await control(host, "More options").click();
    await host.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = host.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Audio", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Microphone" })).toBeEnabled();
    await settings.getByRole("button", { name: "Video", exact: true }).click();
    await plays(settings.locator("video"));
    await settings.getByRole("button", { name: "Backgrounds and effects" }).click();
    await ready();
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    await live(member);
    const incoming = tile(member, "Hedy Lamarr").locator("video");
    await plays(incoming);
    async function sample(mode: string) {
      if (!seconds) return;
      const stats = await incoming.evaluate(async (video: HTMLVideoElement, duration) => {
        const start = performance.now();
        const before = video.getVideoPlaybackQuality();
        let last = start, maxGap = 0, gaps = 0;
        function tick(now: number) {
          maxGap = Math.max(maxGap, now - last);
          if (now - last > 350) gaps++;
          last = now;
          callback = video.requestVideoFrameCallback(tick);
        }
        let callback = video.requestVideoFrameCallback(tick);
        await new Promise(resolve => setTimeout(resolve, duration * 1000));
        video.cancelVideoFrameCallback(callback);
        const end = performance.now();
        const after = video.getVideoPlaybackQuality();
        const dropped = after.droppedVideoFrames - before.droppedVideoFrames;
        const frames = after.totalVideoFrames - before.totalVideoFrames - dropped;
        return { width: video.videoWidth, height: video.videoHeight, fps: +(1000 * frames / (end - start)).toFixed(2),
          dropped, gaps: gaps + Number(end - last > 350), maxGapMs: Math.round(Math.max(maxGap, end - last)) };
      }, seconds);
      console.log(JSON.stringify({ mode, seconds, cores, ...stats }));
      expect(stats.fps).toBeGreaterThan(0);
    }
    await sample("soft");
    await option("Blur background").click();
    await plays(incoming);
    await sample("blur");
    const upload = panel.locator("input[type=file]");
    await upload.setInputFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("broken") });
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(option("Blur background")).toHaveAttribute("aria-pressed", "true");
    const png = await host.evaluate(() => {
      const canvas = document.createElement("canvas");
      const brush = canvas.getContext("2d")!;
      brush.fillStyle = "#ff00ff";
      brush.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL().split(",")[1];
    });
    await upload.setInputFiles({ name: "pink.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect(option("My background")).toHaveAttribute("aria-pressed", "true");
    // The synthetic camera has no person. A magenta corner must cross the actual SFU.
    const pink = () => incoming.evaluate((video: HTMLVideoElement) => {
      const brush = document.createElement("canvas").getContext("2d")!;
      brush.drawImage(video, 0, 0, 100, 100);
      const [red, green, blue] = brush.getImageData(5, 5, 1, 1).data;
      return red > 185 && green < 60 && blue > 185;
    });
    await expect.poll(pink).toBe(true);
    await test.info().attach("backgrounds-call.png", { body: await host.screenshot(), contentType: "image/png" });
    await sample("custom");
    const camera = (await made(host)).filter(item => item.source === "camera");
    expect(camera).toHaveLength(1);
    const photo = host.waitForResponse(response => /\/meet-lounge-(?!thumb-).*\.webp$/.test(response.url()));
    await option("Living room").click();
    expect((await photo).ok()).toBe(true);
    await expect(option("Living room")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(pink).toBe(false);
    expect(photos.filter(url => !url.includes("-thumb-"))).toHaveLength(1);
    const path = test.info().outputPath("backgrounds-places.png");
    await host.screenshot({ path });
    await test.info().attach("backgrounds-places.png", { path, contentType: "image/png" });
    await sample("lounge");
    await hears(member);
    await option("My background").click();
    await expect.poll(pink).toBe(true);
    await option("No background effect").click();
    await expect.poll(pink).toBe(false);
    await plays(incoming);
    await sample("off");
    await option("My background").click();
    await ready();
    await expect.poll(pink).toBe(true);
    expect(assets).toHaveLength(2);
    expect((await made(host)).filter(item => item.source === "camera")).toEqual(camera);
    expect(await open(host)).toEqual(["audio ended", "audio live", "video ended", "video live"]);
    await option("Close").click();
    await control(host, "Turn off camera").click();
    await expect.poll(() => open(host)).toEqual(["audio ended", "audio live", "video ended", "video ended"]);
    await hears(member);
  } finally { await closeAccounts(pages); }
});

test("camera backgrounds hide video if the model cannot load and recover on retry", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [host] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    const download = Promise.withResolvers<void>();
    await host.context().route("**/*.tflite", async route => {
      await download.promise;
      await route.abort();
    }, { times: 1 });
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Blur background", exact: true }).click();
    await host.getByRole("button", { name: "Turn on camera" }).click();
    try {
      await expect(host.getByRole("progressbar", { name: /Loading background files/ })).toBeVisible();
    } finally { download.resolve(); }
    const retry = host.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible({ timeout: 35_000 });
    const preview = host.locator("video.mg-self");
    await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => {
      if (!video.videoWidth) return false;
      const brush = document.createElement("canvas").getContext("2d")!;
      brush.drawImage(video, 0, 0, 4, 4);
      return brush.getImageData(0, 0, 4, 4).data.every((value, index) => index % 4 === 3 || value < 55);
    })).toBe(true);
    await retry.click();
    await host.getByRole("button", { name: "Backgrounds and effects", exact: true }).click();
    const panel = host.getByRole("complementary", { name: "Backgrounds and effects" });
    const ready = () => expect(panel).toHaveAttribute("data-effect-status", /ready|reduced/, { timeout: 25_000 });
    await ready();
    await plays(preview);

    // Hold the loader while the worker starts from cached weights and runtime, without relying on machine speed.
    await panel.getByRole("button", { name: "No background effect" }).click();
    const initialize = Promise.withResolvers<void>();
    await host.context().route("**/vision_wasm_module_internal*.js", async route => {
      await initialize.promise;
      await route.continue();
    }, { times: 1 });
    await panel.getByRole("button", { name: "Blur background", exact: true }).click();
    try {
      await expect(panel.getByRole("progressbar", { name: "Preparing effects from the local cache…" })).toBeVisible();
    } finally { initialize.resolve(); }
    await ready();
    await expect(panel.getByRole("progressbar", { includeHidden: true })).toHaveCount(0);
    await plays(preview);
  } finally { await closeAccounts(pages); }
});
