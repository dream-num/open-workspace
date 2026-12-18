import { expect, test } from "@playwright/test";
import { deviceVoices, voiceFixture } from "./support/device-voices";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("SUT-07: an administrator confirms each group and each invitation in the setup tab", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(WITH_AI, "embedded");
  const stub = await startModelStub();
  try {
    await deviceVoices(page, [{ name: "Local voice", lang: "en-US", localService: true }]);
    await page.goto(server.link);
    const help = page.getByRole("tab", { name: "Ask the agent" });
    await expect(help).toHaveCount(0);
    await makeAdministrator(page);
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(stub.url);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByRole("button", { name: "Confirm the main model" }).click();
    await expect(help).toBeVisible();
    const steps = page.getByRole("tab", { name: "Steps", exact: true });
    await steps.focus();
    await steps.press("ArrowRight");
    await expect(help).toBeFocused();
    await expect(help).toHaveAttribute("aria-selected", "true");
    await help.press("Home");
    await expect(steps).toBeFocused();
    await steps.press("End");
    const pane = page.getByRole("tabpanel", { name: "Ask the agent" });
    await expect(pane).toContainText("gpt-4.1");
    await pane.getByRole("button", { name: "Turn on Copilot for this organization" }).click();
    const site = pane.getByText("Help me create our company home as a Site.", { exact: true });
    const groups = pane.getByText("Help me create groups and invite people from my list.", { exact: true });
    const policy = pane.getByText("Help me choose settings for our company size and country.", { exact: true });
    await expect(site).toBeVisible();
    await expect(policy).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    expect((await pane.boundingBox())?.width).toBe(680);
    await test.info().attach("setup-conversation", { body: await pane.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(groups).toBeInViewport();
    expect((await pane.boundingBox())?.width).toBe(358);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
    await test.info().attach("setup-conversation-phone", { body: await pane.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 1440, height: 900 });

    const names = ["Sales", "Support"];
    const addresses = Array.from({ length: 5 }, (_, index) => `person-${index + 1}@example.test`);
    const acts = [...names.map(name => ({ name: "organization_group_save", arguments: { name } })),
      ...addresses.map(email => ({ name: "organization_invitation_create", arguments: { email } }))];
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "Which groups and addresses?" }, { toolCalls: acts }, { text: "I created the two groups and invited five people." }] }) });
    await groups.click();
    await expect(pane.getByText("Which groups and addresses?", { exact: true })).toBeVisible();
    // Reading the current step keeps the help conversation and its next request available.
    await page.getByRole("tab", { name: "Steps", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    await help.click();
    const field = pane.getByRole("textbox", { name: /^Ask / });
    await field.fill(`Create Sales and Support. Invite ${addresses.join(", ")}.`);
    await field.press("Enter");
    const dialog = pane.getByRole("alertdialog");
    for (const value of [...names, ...addresses]) {
      await expect(dialog).toContainText(value);
      if (value === names[0]) {
        await expect(dialog.locator(".cp-code [data-token~=property]").first()).toBeVisible();
        await test.info().attach("setup-confirm-group", { body: await dialog.screenshot(), contentType: "image/png" });
      }
      await dialog.getByRole("button", { name: "Allow", exact: true }).click();
    }
    await expect(pane.getByText("I created the two groups and invited five people.", { exact: true })).toBeVisible();
    const read = async (id: string) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: {} });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    expect((await read("organization.group.list")).map((group: { name: string }) => group.name)).toEqual(expect.arrayContaining(names));
    expect((await read("organization.invitation.list")).map((invitation: { email: string }) => invitation.email).sort()).toEqual(addresses);
    await page.goto(server.origin + "/#/admin/p/copilot.setup");
    await expect(page.getByRole("heading", { name: "Setup help" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: /^Ask / })).toBeVisible();

    // A reply from a setup turn that finishes after leaving Admin stays silent while ordinary Copilot is visible.
    const call = async (id: string, input: object) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await call("copilot.speech.set", { readAloud: true });
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [
        { toolCalls: [{ name: "organization_group_save", arguments: { name: "Finance" } }] },
        { text: "The setup group stays unchanged." }, { text: "Here is the regular answer." },
      ] }) });
    const adminField = page.getByRole("textbox", { name: /^Ask / });
    await adminField.fill("Set up a Finance group.");
    await adminField.press("Enter");
    const pending = page.getByRole("alertdialog");
    await expect(pending).toContainText("Finance");
    const link = await pending.getByRole("link").getAttribute("href");
    const run = await page.locator(".cp-turn").filter({ has: pending }).getAttribute("data-run");
    expect(link).toBeTruthy();
    await page.evaluate(() => { location.hash = "/copilot"; });
    const ordinary = page.getByRole("main", { name: /^Ask / });
    await expect(ordinary.getByRole("textbox", { name: /^Ask / })).toBeVisible();
    await expect(ordinary.getByText("Set up a Finance group.")).toHaveCount(0);
    await call("workspace.request.decide", { id: link!.split("/").at(-1), decision: "decline" });
    await expect.poll(async () => (await call("copilot.run.read", { id: run })).run.state).toBe("done");
    const regularField = ordinary.getByRole("textbox", { name: /^Ask / });
    await regularField.fill("Reply to this regular conversation.");
    await regularField.press("Enter");
    await expect.poll(async () => (await voiceFixture(page)).said.map(item => item.text)).toEqual(["Here is the regular answer."]);
  } finally {
    await server.stop();
    await stub.close();
  }
});
