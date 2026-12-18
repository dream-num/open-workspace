import { expect, test, type Locator } from "@playwright/test";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/** The live renderer shrinks to a mark as it changes state. Measure the opaque drawing in CSS pixels. */
async function livePainting(canvas: Locator) {
  return canvas.evaluate(element => {
    const face = element as HTMLCanvasElement;
    const pixels = face.getContext("2d")!.getImageData(0, 0, face.width, face.height).data;
    const ratio = face.getBoundingClientRect().width / face.width;
    let count = 0;
    let mark = 0;
    for (let offset = 3; offset < pixels.length; offset += 4) {
      if (pixels[offset] < 128) continue;
      count++;
      mark += offset * pixels[offset];
    }
    return { area: Math.round(count * ratio * ratio), mark };
  });
}

test("SUT-05: the administrator introduces, renames and confirms their agent in three exchanges", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(WITH_AI, "embedded");
  const stub = await startModelStub();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    const steps = page.getByRole("navigation", { name: "Steps of the set-up" });
    const chooseAgent = () => steps.getByRole("button", { name: "Meet your Workspace Agent" }).click();
    const read = async (id: string) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: {} });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await chooseAgent();
    const initial = await read("copilot.agent.get");
    await expect(page.getByText(/Live introduction chat becomes available once an AI model is connected\./)).toBeVisible();
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    expect((await read("copilot.agent.get")).version).toBe(initial.version);
    await steps.getByRole("button", { name: "A model that works" }).click();
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(stub.url);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    // The real model choice is saved, but its response may reach the page after the person opens their agent.
    const saved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route("**/capabilities/models.setup.main", async route => {
      const response = await route.fetch();
      saved.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole("button", { name: "Confirm the main model" }).click();
    try {
      await saved.promise;
      await chooseAgent();
    } finally { release.resolve(); }
    await page.locator(".cp-hello-summary").click();
    const greet = page.getByRole("button", { name: "Introduce yourself" });
    await expect(greet).toHaveCount(0);
    await page.getByRole("button", { name: "Turn on Copilot for this organization" }).click();
    await expect(greet).toBeVisible();
    const greeting = `My name is ${initial.name}. Would you like to keep it?`;
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: greeting, delayMs: 200 },
        { toolCalls: [{ name: "give_answer", arguments: { name: "Acorn", persona: "calm" } }] },
        { text: "Would you like Acorn with a calm character?" },
        { toolCalls: [{ name: "organization_group_save", arguments: { name: "Onboarding" } }] },
        { text: "Onboarding is ready." }, { text: "I'm Acorn. I'll take it one step at a time." }] }) });
    const face = page.getByRole("img", { name: /Ada.*agent/ });
    await greet.click();
    await expect(face).toHaveAttribute("data-state", "thinking");
    await expect(page.getByText(greeting)).toBeVisible();
    const reply = page.getByRole("textbox", { name: "Reply to your agent" });
    await reply.fill("Call yourself Acorn and keep a calm tone.");
    await reply.press("Enter");
    const confirm = page.getByRole("button", { name: "Use Acorn · Calm" });
    await expect(confirm).toBeEnabled();
    expect((await read("copilot.agent.get")).version).toBe(initial.version);
    await page.getByRole("tab", { name: "Ask the agent" }).click();
    const help = page.getByRole("tabpanel", { name: "Ask the agent" });
    const other = help.getByRole("textbox", { name: /^Ask / });
    await other.fill("Create an Onboarding group.");
    await other.press("Enter");
    const ask = help.getByRole("alertdialog");
    await expect(ask).toContainText("Onboarding");
    await ask.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(help.getByText("Onboarding is ready.")).toBeVisible();
    expect((await read("organization.group.list")).map((group: { name: string }) => group.name)).toContain("Onboarding");
    await page.getByRole("tab", { name: "Steps", exact: true }).click();
    await expect(confirm).toBeEnabled();
    await expect(page.getByText(greeting)).toBeVisible();
    expect((await read("copilot.agent.get")).version).toBe(initial.version);

    const canvas = face.locator("canvas");
    await expect(face).toHaveAttribute("data-state", "idle");
    await face.scrollIntoViewIfNeeded();
    await expect.poll(async () => (await livePainting(canvas)).area).toBeGreaterThan(600);
    const before = await livePainting(canvas);
    await expect.poll(async () => (await livePainting(canvas)).mark).not.toBe(before.mark);
    const painting = await livePainting(canvas);
    await test.info().attach("identity-live-face", { body: JSON.stringify({ before, painting }), contentType: "application/json" });
    const intro = page.getByRole("region", { name: "Meet your agent in conversation" });
    await expect(intro.locator(".cp-notice-card")).toContainText("Acorn");
    await expect(intro.locator(".cp-answer").first()).toContainText(greeting);
    const desktopWidth = Math.round((await intro.boundingBox())!.width);
    await test.info().attach("first-run-identity-wide", { body: await page.locator(".setup-step").screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(face).toHaveAttribute("data-still", "true");
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
    const phoneWidth = Math.round((await intro.boundingBox())!.width);
    expect(desktopWidth).toBeGreaterThan(phoneWidth);
    await test.info().attach("identity-measurements", { body: JSON.stringify({ desktopWidth, phoneWidth }), contentType: "application/json" });
    await test.info().attach("first-run-identity-confirmation", { body: await page.locator(".setup-step").screenshot(), contentType: "image/png" });
    await confirm.click();
    await expect(page.getByText("I'm Acorn. I'll take it one step at a time.")).toBeVisible();
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Acorn");
    expect(await read("copilot.agent.get")).toMatchObject({ name: "Acorn", persona: "calm", version: initial.version + 1 });
    await page.getByRole("button", { name: "Keep this identity and continue" }).click();
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();

    await chooseAgent();
    await page.locator(".cp-hello-summary").click();
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "I am Acorn. Keep my name?" },
        { toolCalls: [{ name: "give_answer", arguments: { name: "Birch", persona: "direct" } }] }, { text: "Should I keep Birch?" }] }) });
    await greet.click();
    await expect(reply).toBeEnabled();
    await reply.fill("Maybe Birch instead.");
    await reply.press("Enter");
    await expect(page.getByRole("button", { name: "Use Birch · Direct" })).toBeEnabled();
    await reply.fill("skip");
    await reply.press("Enter");
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    expect(await read("copilot.agent.get")).toMatchObject({ name: "Acorn", persona: "calm", version: initial.version + 1 });
  } finally {
    await server.stop();
    await stub.close();
  }
});
