import { expect, test } from "@playwright/test";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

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
    await expect(page.getByText("Choose a main model to talk to your agent.")).toBeVisible();
    await page.getByRole("button", { name: "Skip", exact: true }).click();
    expect((await read("copilot.agent.get")).version).toBe(initial.version);
    await steps.getByRole("button", { name: "A model that works" }).click();
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(stub.url);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByRole("button", { name: "Confirm the main model" }).click();
    await chooseAgent();
    const greet = page.getByRole("button", { name: "Introduce yourself" });
    await expect(greet).toHaveCount(0);
    await page.getByRole("button", { name: "Turn on Copilot for this organization" }).click();
    await expect(greet).toBeVisible();
    const greeting = `My name is ${initial.name}. Would you like to keep it?`;
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: greeting, delayMs: 200 },
        { toolCalls: [{ name: "give_answer", arguments: { name: "Acorn", persona: "calm" } }] },
        { text: "Would you like Acorn with a calm character?" }, { text: "I'm Acorn. I'll take it one step at a time." }] }) });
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
    const intro = page.getByRole("region", { name: "Meet your agent in conversation" });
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
    await expect(page.getByRole("heading", { name: "Acorn" })).toBeVisible();
    expect(await read("copilot.agent.get")).toMatchObject({ name: "Acorn", persona: "calm", version: initial.version + 1 });
    await page.getByRole("button", { name: "Keep this identity and continue" }).click();
    await expect(page.getByRole("heading", { name: "Features, the few that matter" })).toBeVisible();

    await chooseAgent();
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
    await expect(page.getByRole("heading", { name: "Features, the few that matter" })).toBeVisible();
    expect(await read("copilot.agent.get")).toMatchObject({ name: "Acorn", persona: "calm", version: initial.version + 1 });
  } finally {
    await server.stop();
    await stub.close();
  }
});
