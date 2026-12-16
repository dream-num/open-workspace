import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";
import { trackPosition } from "./support/track-position";

for (const pack of ["google", "slack"]) {
  for (const width of [1440, 1024, 390]) {
    test(`${pack} keeps an urgent notification steady when joining and leaving a meeting at ${width}px`, async ({ browser }) => {
      const pages = await prepareAccounts(browser);
      const [host] = pages;
      const prefs = await call<{ allowP0OutsideHours: boolean }>(host, "notifications.attention.preferences.get");
      try {
        await host.setViewportSize({ width, height: 844 });
        await call(host, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
        const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
        await visit(host, "?pack=" + pack + "#/meet");
        const code = host.getByRole("textbox", { name: "Enter a code or link" });
        await expect(code).toBeVisible();
        const { ids } = await call<{ ids: string[] }>(host, "notifications.attention.create", {
          kind: "admin.incident.open", title: "Urgent meeting notice", level: "P0", levelReason: "Delivery is blocked", decision: false,
        });
        const card = host.getByTestId("attention-card");
        await expect(card).toContainText("Urgent meeting notice");
        const check = await trackPosition(card);
        await code.fill(meeting.code);
        await code.press("Enter");
        await expect(host.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
        await host.getByRole("button", { name: "Join now" }).click();
        await expect(host.getByTestId("tile")).toBeVisible();
        await expect(card).toBeInViewport();
        await host.getByRole("button", { name: "In-call messages", exact: true }).click({ trial: true });
        await host.getByRole("button", { name: "Raise hand" }).click();
        await expect(host.getByRole("button", { name: "Lower hand" })).toBeVisible();
        await host.getByRole("button", { name: "Leave call" }).click();
        await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
        await host.getByRole("button", { name: "Return to home screen" }).click();
        await expect(code).toBeVisible();
        await check();
        await call(host, "notifications.notification.remove", { ids });
      } finally {
        await call(host, "notifications.attention.preferences.update", { allowP0OutsideHours: prefs.allowP0OutsideHours });
        await closeAccounts(pages);
      }
    });
  }
}

test("the phone lobby shows when an active camera or microphone stops", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const phone = pages[0];
  try {
    await phone.setViewportSize({ width: 390, height: 844 });
    // The browser owns the tracks and emits ended when their test sources close.
    await phone.addInitScript(() => {
      type GeneratedTrack = MediaStreamTrack & { writable: WritableStream };
      const Generator = (window as unknown as {
        MediaStreamTrackGenerator: new (init: { kind: "video" | "audio" }) => GeneratedTrack;
      }).MediaStreamTrackGenerator;
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async (constraints: MediaStreamConstraints) => {
        const kind = constraints.video ? "video" : "audio";
        const track = new Generator({ kind });
        const writer = track.writable.getWriter();
        document.documentElement.dataset[kind] = track.id;
        if (typeof constraints.video === "object") {
          document.documentElement.dataset.facing = String(constraints.video.facingMode);
        }
        window.addEventListener(`finish-${kind}`, () => { if (track.readyState === "live") void writer.close(); }, { once: true });
        return new MediaStream([track]);
      } });
    });
    const { meeting } = await call<{ meeting: { link: string } }>(phone, "meet.meeting.create", {});
    await visit(phone, meeting.link);
    await phone.getByRole("button", { name: "Turn on camera" }).click();
    await expect(phone.locator("video.mg-self")).toBeVisible();
    await expect(phone.locator("html")).toHaveAttribute("data-facing", "user");
    await phone.getByRole("button", { name: "Switch camera" }).click();
    await expect(phone.locator("html")).toHaveAttribute("data-facing", "environment");
    await phone.getByRole("button", { name: "Turn on microphone" }).click();
    await expect(phone.locator("html")).toHaveAttribute("data-audio", /.+/);
    await phone.evaluate(() => { window.dispatchEvent(new Event("finish-video")); });
    await expect(phone.getByText("The camera stopped. Turn it off and on to retry.")).toBeVisible();
    await expect(phone.locator("video.mg-self")).toHaveCount(0);
    await phone.evaluate(() => { window.dispatchEvent(new Event("finish-audio")); });
    await expect(phone.getByText("The microphone stopped. Turn it off and on to retry.")).toBeVisible();
    await phone.getByRole("button", { name: "Turn off camera" }).click();
    await phone.getByRole("button", { name: "Turn on camera" }).click();
    await expect(phone.locator("video.mg-self")).toBeVisible();
    await expect(phone.getByText("The camera stopped. Turn it off and on to retry.")).toHaveCount(0);
    await expect(phone.getByText("The microphone stopped. Turn it off and on to retry.")).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("a call without a media service says so and keeps the microphone, the camera and the screen off with the reason", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    // This server has no media service (rtc.mediaUrl): the person is in the call, and is told what it cannot carry.
    const reason = "Audio, video and screen sharing are unavailable for this call.";
    await expect(host.locator(".mc-media-notice")).toHaveText(reason);
    for (const name of ["Turn on microphone", "Turn on camera"]) {
      const control = host.locator(".mc-controls").getByRole("button", { name, exact: true });
      await expect(control).toBeDisabled();
      await expect(control).toHaveAttribute("title", reason);
    }
    const present = host.getByRole("button", { name: "Share screen or present a file" });
    await expect(present.locator("svg")).toHaveCount(1);
    await expect(host.getByRole("button", { name: "Present a file", exact: true })).toHaveCount(0);
    await present.focus();
    await host.keyboard.press("Enter");
    await expect(host.getByRole("menuitem", { name: /Share screen/ })).toBeDisabled();
    await expect(host.getByRole("menu")).toContainText(reason);
    await expect(host.getByRole("menuitem", { name: "Present a file" })).toBeEnabled();
    await expect(host.getByRole("dialog", { name: "Present a workspace file" })).toHaveCount(0);
    await host.keyboard.press("Escape");
    await expect(present).toBeFocused();
    await expect(host.getByRole("menu")).toBeHidden();
    const microphone = host.locator(".mc-controls").getByRole("button", { name: "Turn on microphone", exact: true });
    await microphone.hover();
    await expect(host.getByRole("tooltip")).toHaveText(reason);
    await host.mouse.move(0, 0);
    await expect(microphone).toHaveAttribute("title", reason);
    await expect(host.locator(".mc-tile video")).toHaveCount(0);
    // The join says the same to a program, and hands out no grant and no signaling address.
    const stored = await host.evaluate(() => {
      const entry = Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint."));
      if (!entry) throw new Error("Missing meeting endpoint");
      return JSON.parse(entry[1]) as { call: string; endpoint: string };
    });
    const { join } = await call<{ join: { media: { state: string }; grant?: string; signaling?: string; call: { mediaEpoch: number } } }>(host, "meet.session.join", { code: meeting.code, endpoint: stored.endpoint });
    expect([join.media.state, join.grant, join.signaling, join.call.mediaEpoch]).toEqual(["not_configured", undefined, undefined, 0]);
    await expect(host.locator(".mc-top").getByRole("button", { name: "People", exact: true })).toHaveText("1");
    await expect(host.getByRole("button", { name: "Leave call" })).not.toHaveAttribute("aria-haspopup");
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("RAT-33: a three-person call fills the available stage and keeps the controls centered", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [host, first] = pages;
  try {
    await host.setViewportSize({ width: 2560, height: 1350 });
    const { meeting } = await call<{ meeting: { link: string } }>(host, "meet.meeting.create", { title: "Design review" });
    const grid = host.locator(".mc-grid");
    const tiles = grid.getByTestId("tile");
    for (const [index, page] of pages.entries()) {
      await visit(page, meeting.link);
      await page.getByRole("button", { name: "Join now" }).click();
      await expect(page.getByRole("button", { name: "Leave call" })).toBeVisible();
      await expect(tiles).toHaveCount(index + 1);
      if (page === first) {
        await expect(grid.locator("[data-self]")).toHaveCSS("width", "234px");
        await expect(grid.locator("[data-self]")).toHaveCSS("height", "132px");
      }
    }

    async function layout() {
      return grid.evaluate(stage => {
        const area = stage.getBoundingClientRect();
        const boxes = Array.from(stage.children, element => element.getBoundingClientRect());
        const bar = document.querySelector(".mc-bar")!;
        const controls = bar.querySelector(".mc-controls")!.getBoundingClientRect();
        return {
          rows: boxes.filter((box, index) => !index || box.top !== boxes[index - 1].top).length,
          inside: boxes.every(box => box.left >= area.left - 1 && box.right <= area.right + 1
            && box.top >= area.top - 1 && box.bottom <= area.bottom + 1),
          coverage: boxes.reduce((sum, box) => sum + box.width * box.height, 0) / (area.width * area.height),
          offset: Math.abs(controls.left + controls.width / 2 - innerWidth / 2),
          overflow: bar.scrollWidth - bar.clientWidth,
        };
      });
    }

    await expect.poll(async () => (await layout()).rows).toBe(1);
    await info.attach("three-person-call", { body: await host.screenshot(), contentType: "image/png" });
    const bar = host.locator(".mc-bar");
    const top = host.locator(".mc-top");
    await expect(top.getByRole("button", { name: "People", exact: true })).toHaveText("3");
    await expect(top.getByRole("button", { name: "Meeting details" })).toBeVisible();
    await expect(bar.getByRole("button", { name: "End the call for everyone" })).toHaveCount(0);
    const hangUp = bar.getByRole("button", { name: "Leave call" });
    const choice = host.getByRole("dialog", { name: "Leave or end the call?" });
    await hangUp.click();
    await expect(choice.getByRole("button", { name: "Just leave" })).toBeVisible();
    await host.keyboard.press("Escape");
    await expect(hangUp).toBeFocused();
    await hangUp.click();
    await choice.getByRole("button", { name: "Close" }).click();
    await expect(tiles).toHaveCount(3);

    await host.setViewportSize({ width: 1360, height: 880 });
    const media = bar.locator(".mc-controls");
    await expect(media.locator(":scope > .mc-group + .mc-group")).toHaveCount(1);
    await expect(media.getByRole("button", { name: /Search privately|listen to my microphone/ })).toHaveCount(0);
    const tools = top.getByRole("button", { name: /^Private agent tools/ });
    await tools.click();
    await expect(host.getByRole("button", { name: /Search privately with/ })).toBeVisible();
    await expect(host.getByRole("button", { name: /listen to my microphone/ })).toBeDisabled();
    await host.keyboard.press("Escape");
    await expect(tools).toBeFocused();
    const languages = media.getByRole("button", { name: "Captions and translation" });
    const options = host.getByTestId("caption-translation-popover");
    await languages.hover();
    await expect(options).toBeVisible();
    await options.hover();
    await expect(options.getByRole("button", { name: "Turn on captions" })).toBeVisible();
    await expect(options.getByRole("switch", { name: "Spoken interpretation" })).toBeVisible();
    await host.mouse.move(10, 10);
    await expect(options).toBeHidden();
    await languages.focus();
    await host.keyboard.press("Enter");
    await expect(options).toBeVisible();
    await host.keyboard.press("Escape");
    await expect(options).toBeHidden();
    await expect(languages).toBeFocused();
    const hints = [
      ["Backgrounds and effects", "Backgrounds and effects"], ["AI assistant", "AI assistant"],
      ["Agenda", "Agenda"], ["Sources", "Sources and open questions"],
      ["Meeting details", "Meeting details"], ["People", "People"], ["In-call messages", "In-call messages"],
      ["Activities", "Activities: polls, Q&A, breakout rooms and quizzes"], ["Host controls", "Host controls"], ["Recording", "Recording"],
    ] as const;
    const tip = host.getByRole("tooltip");
    for (const [label, hint] of hints) {
      const button = host.locator(".mc-bar, .mc-top").getByRole("button", { name: label, exact: true });
      await button.hover();
      await expect(tip).toHaveText(hint);
      await expect(tip).toBeInViewport();
      const bubble = await tip.boundingBox();
      const controls = await host.locator(".mc-controls").boundingBox();
      expect(bubble!.y + bubble!.height).toBeLessThanOrEqual(controls!.y);
      await host.mouse.move(10, 10);
      await expect(tip).toBeHidden();
    }
    await bar.getByRole("button", { name: "Agenda", exact: true }).focus();
    await host.keyboard.press("Tab");
    await expect(tip).toHaveText("Sources and open questions");
    await host.keyboard.press("Escape");
    await expect(tip).toBeHidden();
    await host.getByRole("button", { name: "People", exact: true }).click();
    const people = host.getByRole("complementary", { name: "People" });
    await expect(people).toBeVisible();
    const add = people.getByRole("button", { name: "Add people" });
    const invite = people.getByTestId("external-invite-form");
    await expect(invite).toBeHidden();
    await add.click();
    await expect(invite).toBeVisible();
    expect(await invite.evaluate(form => form.scrollWidth - form.clientWidth)).toBeLessThanOrEqual(1);
    await add.click();
    const search = people.getByRole("searchbox", { name: "Search for people" });
    await search.fill("ada");
    await expect(people.getByRole("listitem")).toHaveCount(1);
    const more = people.getByRole("button", { name: "More actions for Ada Lovelace" });
    await expect(more).toBeVisible();
    await more.focus();
    await host.keyboard.press("Enter");
    await expect(host.getByRole("menuitem", { name: "Make co-host" })).toBeVisible();
    const actions = host.getByRole("menu").filter({ has: host.getByRole("menuitem", { name: "Make co-host" }) });
    expect(await actions.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await host.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await search.fill("nobody-here");
    await expect(people.getByText("No matching participants")).toBeVisible();
    await search.clear();
    await expect(people.getByRole("listitem")).toHaveCount(3);
    await expect(people.getByRole("menuitem")).toHaveCount(0);
    await info.attach("participants", { body: await people.screenshot(), contentType: "image/png" });
    await expect.poll(async () => (await layout()).rows).toBe(2);
    expect((await layout()).coverage).toBeGreaterThan(0.94);
    await host.getByRole("button", { name: "People", exact: true }).click();

    for (const [width, height] of [[2560, 1350], [1440, 900], [1280, 800], [1024, 768], [900, 768], [390, 844]]) {
      await host.setViewportSize({ width, height });
      await expect.poll(async () => (await layout()).inside).toBe(true);
      const result = await layout();
      expect(result.coverage).toBeGreaterThan(0.94);
      expect(result.offset).toBeLessThan(1);
      expect(result.overflow).toBeLessThanOrEqual(1);
      if (width >= 1024) expect((await bar.boundingBox())!.height).toBe(80);
      if (width === 900) {
        const controls = await host.locator(".mc-controls").boundingBox();
        for (const label of ["Sources", "Activities"]) {
          await bar.getByRole("button", { name: label, exact: true }).hover();
          await expect(tip).toBeVisible();
          expect((await tip.boundingBox())!.y).toBeGreaterThanOrEqual(controls!.y + controls!.height);
          await host.mouse.move(10, 10);
          await expect(tip).toBeHidden();
        }
      }
    }
    const present = media.getByRole("button", { name: "Share screen or present a file" });
    await present.click();
    const menu = host.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveCount(2);
    expect(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    const bounds = (await menu.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual((await present.boundingBox())!.y);
    await menu.getByRole("menuitem", { name: "Present a file" }).click();
    const picker = host.getByRole("dialog", { name: "Present a workspace file" });
    await expect(picker).toBeVisible();
    await host.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(present).toBeFocused();
    await hangUp.click();
    await expect(choice).toBeVisible();
    expect(await choice.evaluate(dialog => dialog.scrollWidth - dialog.clientWidth)).toBeLessThanOrEqual(1);
    await info.attach("hang-up", { body: await host.screenshot(), contentType: "image/png" });
    await choice.getByRole("button", { name: "End the call for everyone" }).click();
    await expect(first.getByRole("heading", { name: "The call has ended" })).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("a phone opens a device-free lobby, rotates and returns to the same call endpoint", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    const device = await host.context().newCDPSession(host);
    await device.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await host.setViewportSize({ width: 390, height: 844 });
    await visit(host, "#/meet");
    await expect(host.locator(".meet-phone")).toBeVisible();
    const create = host.getByRole("button", { name: "New meeting", exact: true });
    await create.click();
    await host.keyboard.press("Escape");
    await expect(create).toBeFocused();
    await create.click();
    await host.getByRole("menuitem", { name: "Create a meeting for later" }).click();
    const link = host.getByRole("dialog");
    await expect(link.getByTestId("meeting-link")).toContainText(/#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}/);
    await link.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toBeVisible();
    const endpoint = await host.evaluate(() => {
      const entry = Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint."));
      if (!entry) throw new Error("Missing meeting endpoint");
      return JSON.parse(entry[1]) as { call: string; endpoint: string };
    });
    await host.setViewportSize({ width: 844, height: 390 });
    await expect(host.locator(".meet-phone")).toBeVisible();
    await device.send("Page.setWebLifecycleState", { state: "frozen" });
    await device.send("Page.setWebLifecycleState", { state: "active" });
    await host.setViewportSize({ width: 390, height: 844 });
    await host.getByRole("button", { name: "Raise hand" }).click();
    await expect(host.getByRole("button", { name: "Lower hand" })).toBeVisible();
    const state = await call<{ participants: { endpoints: { id: string }[] }[] }>(host, "rtc.call.get", { call: endpoint.call });
    expect(state.participants).toHaveLength(1);
    expect(state.participants[0].endpoints.map(item => item.id)).toEqual([endpoint.endpoint]);
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    expect(await host.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally { await closeAccounts(pages); }
});

test("a removed member loses the roster and the same meeting code opens a fresh session", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const { meeting } = await call<{ meeting: { code: string } }>(host, "meet.meeting.create", {});
    await visit(host, `#/meet/${meeting.code}`);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    const { meeting: { call: first } } = await call<{ meeting: { call: { id: string } } }>(host, "meet.meeting.get", { code: meeting.code });
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    await call(host, "meet.message.post", { call: first.id, text: "First in-call message" });
    await member.getByRole("button", { name: "In-call messages" }).click();
    await expect(member.getByText("First in-call message", { exact: true })).toBeVisible();
    await member.getByRole("textbox", { name: "Send a message" }).fill("Second in-call message");
    await member.getByRole("button", { name: "Send", exact: true }).click();
    await expect(member.getByText("Second in-call message", { exact: true })).toBeVisible();
    await member.getByRole("button", { name: "Close", exact: true }).click();
    await member.getByRole("button", { name: "Raise hand" }).click();
    await expect(member.getByRole("button", { name: "Lower hand" })).toBeVisible();

    const storage = await member.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith("meet.endpoint.")));
    expect(storage).toBeDefined();
    await Promise.all([host, member].map(page => page.getByRole("button", { name: "People", exact: true }).click()));
    await expect(member.getByRole("button", { name: "Host controls" })).toHaveCount(0);
    await expect(member.getByRole("button", { name: "End the call for everyone" })).toHaveCount(0);
    await expect(member.getByRole("button", { name: /Turn off .* microphone|Remove .* from the call/ })).toHaveCount(0);
    await expect(member.getByRole("button", { name: /More actions for/ })).toHaveCount(0);
    const mute = host.getByRole("button", { name: "Turn off Ada Lovelace's microphone" });
    await mute.click();
    for (const page of [host, member]) {
      const muted = page.getByRole("listitem").filter({ has: page.getByText("Microphone turned off by a host", { exact: true }) });
      await expect(muted).toContainText("Ada Lovelace");
    }
    await expect(mute).toHaveCount(0);
    await host.getByRole("button", { name: "More actions for Ada Lovelace" }).click();
    await host.getByRole("menuitem", { name: "Remove Ada Lovelace from the call" }).click();
    await expect(member.getByRole("heading", { name: "You no longer have access to this call" })).toBeVisible();
    await expect(member.getByTestId("tile")).toHaveCount(0);
    await expect(member.getByRole("button", { name: "Raise hand" })).toHaveCount(0);

    await expect(host.getByTestId("tile")).toHaveCount(1);
    await expect(host.getByRole("button", { name: "People", exact: true })).toHaveText("1");
    await call(host, "rtc.call.end", { call: first.id });
    await expect(host.getByRole("heading", { name: "The call has ended" })).toBeVisible();
    const next = await call<{ join: { call: { id: string } } }>(host, "meet.session.join", { code: meeting.code });
    expect(next.join.call.id).not.toBe(first.id);
    await member.evaluate(([key, value]) => sessionStorage.setItem(key, value), storage!);
    await visit(member, `#/meet/${meeting.code}`);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.getByTestId("tile")).toHaveCount(2);
    expect(await member.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).call, storage![0])).toBe(next.join.call.id);
  } finally { await closeAccounts(pages); }
});

test("a member leaves a meeting for themselves and a co-host can end it for everyone", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [host, member] = pages;
  try {
    const memberId: string = (await (await member.request.get(api("session"))).json()).principal.user.id;
    const { meeting } = await call<{ meeting: { id: string; link: string } }>(host, "meet.meeting.create", {});
    await visit(host, meeting.link);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await visit(member, meeting.link);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(2);

    await member.getByRole("button", { name: "Leave call" }).click();
    await expect(member.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    await expect(host.getByTestId("tile")).toHaveCount(1);
    await host.getByRole("button", { name: "Raise hand" }).click();
    await expect(host.getByRole("button", { name: "Lower hand" })).toBeVisible();

    await call(host, "meet.meeting.update", { meeting: meeting.id, cohosts: [memberId] });
    await visit(member, meeting.link);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toHaveCount(2);
    for (const page of [host, member]) {
      await page.getByRole("button", { name: "People", exact: true }).click();
      await expect(page.getByText("Co-host", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /Turn off .* microphone|Remove .* from the call/ })).toHaveCount(0);
    }
    await member.getByRole("button", { name: "Leave call" }).click();
    await member.getByRole("dialog", { name: "Leave or end the call?" }).getByRole("button", { name: "End the call for everyone" }).click();
    for (const page of [host, member]) {
      await expect(page.getByRole("heading", { name: "The call has ended" })).toBeVisible();
      await expect(page.getByTestId("tile")).toHaveCount(0);
    }
  } finally { await closeAccounts(pages); }
});

test("the caller and the invited person enter a direct call and another member sees the refusal", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [caller, invitee, other] = pages;
  try {
    await visit(caller, "#/meet/calls");
    await call(caller, "identity.account.avatar.set", { portraitId: 129 });
    await caller.getByRole("checkbox", { name: "Choose Ada Lovelace" }).check();
    await caller.getByRole("button", { name: "Call", exact: true }).click();
    await expect(caller.getByRole("button", { name: "Leave call" })).toBeVisible();
    await visit(invitee, "#/meet");
    const incoming = invitee.getByRole("alertdialog");
    await expect(incoming.getByRole("heading", { name: "Hedy Lamarr" })).toBeVisible();
    await expect(incoming.locator("img.m-avatar")).toHaveAttribute("src", "/avatars/fluent/129.webp");
    await incoming.getByRole("button", { name: "Accept" }).click();
    await expect(invitee.getByTestId("tile")).toHaveCount(2);
    await visit(other, new URL(caller.url()).hash);
    await expect(other.getByRole("heading", { name: "You can't join this call" })).toBeVisible();
    await expect(other.getByTestId("tile")).toHaveCount(0);
    await invitee.getByRole("button", { name: "Leave call" }).click();
    await expect(caller.getByTestId("tile")).toHaveCount(0);
  } finally {
    try { await call(caller, "identity.account.avatar.remove"); }
    finally { await closeAccounts(pages); }
  }
});

test("a guest asks to enter a later occurrence and sees only that call's messages", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [host, guest] = pages;
  try {
    const org = await call<{ id: string }>(host, "organization.organization.create", { name: "Recurring meeting test" });
    await workIn(host, org.id);
    const invitation = await call<{ id: string }>(host, "organization.invitation.create", { email: "grace@example.com", role: "guest" });
    expect((await guest.request.post(api("invitations/" + invitation.id))).ok()).toBe(true);
    await workIn(guest, org.id);
    const { meeting } = await call<{ meeting: { id: string; link: string } }>(host, "meet.meeting.create",
      { recurrence: "FREQ=WEEKLY;BYDAY=MO", guests: true, access: "trusted" });
    const session = () => call<{ join: { call: { id: string } } }>(host, "meet.session.join", { meeting: meeting.id });
    const first = (await session()).join.call.id;
    await call(host, "meet.message.post", { call: first, text: "Private first occurrence" });
    await call(host, "rtc.call.end", { call: first });

    const second = (await session()).join.call.id;
    expect(second).not.toBe(first);
    await call(host, "meet.message.post", { call: second, text: "Welcome to this occurrence" });
    await visit(guest, meeting.link);
    await guest.getByRole("button", { name: "Ask to join" }).click();
    await expect(guest.getByRole("heading", { name: "Asking to be let in…" })).toBeVisible();
    await expect(guest.getByTestId("tile")).toHaveCount(0);
    const roster = await call<{ participants: { id: string; admission: string }[] }>(host, "rtc.call.get", { call: second });
    const waiting = roster.participants.find(person => person.admission === "waiting")!;
    await call(host, "rtc.participant.admit", { call: second, participant: waiting.id, admit: true });
    await expect(guest.getByTestId("tile")).toHaveCount(2);
    await guest.getByRole("button", { name: "In-call messages" }).click();
    await expect(guest.getByText("Welcome to this occurrence", { exact: true })).toBeVisible();
    await expect(guest.getByText("Private first occurrence", { exact: true })).toHaveCount(0);
    await call(host, "rtc.call.end", { call: second });
  } finally { await closeAccounts(pages); }
});

test("a meeting planned in another time zone shows the reader's time first, with its own time and zone beside it (G7)", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    // Kiritimati is UTC+14: no reader of these tests is on its clock, so the meeting's own time is always named.
    const start = Date.now() + 2 * 60_000;
    const title = "Line Islands sync " + start;
    const { meeting } = await call<{ meeting: { timeZone: string; local: { start: string } } }>(host, "meet.meeting.create", {
      title, start, end: start + 30 * 60_000, timeZone: "Pacific/Kiritimati",
    });
    expect(meeting.timeZone).toBe("Pacific/Kiritimati");
    await visit(host, "#/meet");
    const item = host.getByRole("listitem").filter({ hasText: title });
    await expect(item).toBeVisible();
    await expect(item.locator(".mh-list-zone")).toContainText("GMT+14");
    await expect(item.locator(".mh-list-zone")).toHaveAttribute("title", "In the meeting's own time zone, Pacific/Kiritimati");
  } finally {
    await closeAccounts(pages);
  }
});
