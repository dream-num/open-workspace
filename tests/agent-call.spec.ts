import { expect, test } from "@playwright/test";

test("an agent invitation takes no microphone until accepted and hang-up stays available when permission is denied", async ({ page }) => {
  let state = "ringing";
  const id = "scheduled-call";
  let session = "";
  const invitation = () => ({ id, session, state, createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const decisions: string[] = [];
  // Supply a ringing invitation without waiting for a wall clock minute; the private thread itself is the caller's real one.
  await page.route("**/capabilities/copilot.agent.conversation.get", async route => {
    const response = await route.fetch();
    const data = await response.json();
    session = data.session;
    await route.fulfill({ response, json: { ...data, invitation: invitation() } });
  });
  await page.route("**/capabilities/copilot.agent.call.respond", async route => {
    const { decision } = route.request().postDataJSON();
    decisions.push(decision);
    state = decision === "accept" ? "accepted" : decision === "decline" ? "declined" : "ended";
    await route.fulfill({ json: invitation() });
  });
  await page.route("**/capabilities/models.voice.get", route => route.fulfill({ json: {
    state: "ready", use: "copilot.voice", engine: "server", engines: ["server"], ending: "send", silenceSeconds: 0, maxSeconds: 120,
  } }));
  await page.addInitScript(() => {
    let requests = 0;
    Object.defineProperty(window, "callMicrophoneRequests", { get: () => requests });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
      requests++;
      throw new DOMException("Permission denied", "NotAllowedError");
    } });
  });
  const microphones = () => page.evaluate(() => Reflect.get(window, "callMicrophoneRequests") as number);
  await page.goto("/#/drive");
  const ring = page.getByRole("alertdialog", { name: "Agent call" });
  await expect(ring).toBeVisible();
  expect(await microphones()).toBe(0);
  await ring.getByRole("button", { name: "Decline" }).click();
  await expect(ring).toHaveCount(0);
  expect(await microphones()).toBe(0);
  state = "ringing";
  await page.reload();
  await ring.getByRole("button", { name: "Accept call" }).click();
  const active = page.getByRole("region", { name: "Agent call" });
  await expect(active.getByText(/Microphone permission was denied/)).toBeVisible();
  expect(await microphones()).toBe(1);
  await expect(active.getByRole("link", { name: "Open private chat" })).toHaveAttribute("href", "#/chat/agent");
  await page.reload();
  await expect(active.getByRole("button", { name: "Resume on this device" })).toBeVisible();
  expect(await microphones()).toBe(0);
  await active.getByRole("button", { name: "Hang up" }).click();
  await expect(active).toHaveCount(0);
  expect(decisions).toEqual(["decline", "accept", "end"]);
});
