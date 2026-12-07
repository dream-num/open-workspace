import { expect, test } from "@playwright/test";
import type { AgentRule } from "@open-workspace/copilot-contracts";
import type { SkillView } from "@open-workspace/core/skills";
import { freshServer, makeAdministrator } from "./support/first-run";

test("SUT-05: working independently and using a skill require the person's choice, within organization limits", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await freshServer();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    const step = page.getByRole("navigation", { name: "Steps of the set-up" }).getByRole("button", { name: "Meet your Workspace Agent" });
    await expect(step).toBeVisible();
    const request = async <T>(id: string, data = {}): Promise<T> => {
      const answer = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data, headers: { origin: server.origin } });
      expect(answer.ok(), `${id}: ${await answer.text()}`).toBe(true);
      return answer.json();
    };
    await request("models.connection.create", {
      preset: "self-hosted",
      name: "Setup Preferences Stub",
      address: "http://127.0.0.1:1/v1",
      models: ["stub-chat"],
      private: true,
    });
    await page.reload();
    await step.click();
    const personal = page.getByLabel("Let my agent work on its own");
    const organization = page.getByRole("region", { name: "Limits for everyone in this organization" });
    const limit = organization.getByRole("group", { name: "Works on its own" });
    const skill = page.getByRole("button", { name: "Turn on Quick overview" });
    const personalRule = async () => (await request<AgentRule[]>("copilot.policy.get")).find(rule => rule.key === "copilot.agentProactive")!;
    const made = () => request<SkillView[]>("copilot.skill.list");
    await expect(skill).toBeVisible();
    const initial = await personalRule();
    await personal.selectOption("false");
    await limit.getByRole("combobox").selectOption("false");
    await limit.getByRole("button", { name: "Review organization change" }).click();
    await expect(limit.getByRole("status")).toContainText("Off");
    await page.getByRole("button", { name: "Later", exact: true }).click();
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    await step.click();
    await expect(personal).toHaveValue("");
    await expect(limit).toContainText("Saved version 0");
    expect(await personalRule()).toEqual(initial);
    expect(await made()).toEqual([]);

    await personal.selectOption("true");
    await page.getByRole("button", { name: "Save my choice" }).click();
    await expect.poll(async () => (await personalRule()).own).toBe(true);
    await limit.getByRole("combobox").selectOption("false");
    await limit.getByRole("button", { name: "Review organization change" }).click();
    await limit.getByRole("button", { name: "Confirm organization change" }).click();
    await expect(limit).toContainText("Saved version 1");
    await expect(personal.locator('option[value="true"]')).toBeDisabled();
    expect(await personalRule()).toMatchObject({ value: false, level: "organization", own: true, overridden: true });
    const autonomy = organization.getByRole("group", { name: "Autonomy" });
    await autonomy.getByRole("combobox").selectOption("suggest");
    await autonomy.getByRole("button", { name: "Review organization change" }).click();
    await expect(autonomy.getByRole("status")).toContainText("Suggest");
    await request("admin.setting.change", { key: "copilot.agentAutonomy", value: "forMe", expectedVersion: 0, lock: "Pilot team" });
    await autonomy.getByRole("button", { name: "Confirm organization change" }).click();
    await expect(autonomy.getByRole("alert")).toBeVisible();
    await expect(autonomy).toContainText("Pilot team");
    await expect(autonomy).toContainText("Saved version 1");

    // The server has committed the file when the browser loses the first response.
    await page.route("**/workspace-api/capabilities/copilot.skill.create", async route => {
      const answer = await route.fetch();
      expect(answer.ok()).toBe(true);
      await route.abort();
    }, { times: 1 });
    await skill.click();
    await expect.poll(async () => (await made()).length).toBe(1);
    await expect(skill).toBeEnabled();
    await skill.click();
    await expect(page.getByRole("button", { name: "Turn off Quick overview" })).toBeVisible();
    expect((await made()).map(({ template, state }) => [template, state])).toEqual([["quick-overview", "on"]]);
    const cards = page.getByRole("region", { name: "How should your agent work?" }).getByRole("list");
    const columns = () => cards.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(await columns()).toBe(2);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await columns()).toBe(1);
    await expect(organization).toBeVisible();
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
    await test.info().attach("first-run-agent-preferences", { body: await organization.screenshot(), contentType: "image/png" });
  } finally { await server.stop(); }
});
