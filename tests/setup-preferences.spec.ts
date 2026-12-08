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
    const rail = page.getByRole("navigation", { name: "Steps of the set-up" });
    const featuresStep = rail.getByRole("button", { name: "Features, the few that matter" });
    const agentStep = rail.getByRole("button", { name: "Meet your Workspace Agent" });
    await expect(agentStep).toBeVisible();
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

    const personalRule = async () => (await request<AgentRule[]>("copilot.policy.get")).find(rule => rule.key === "copilot.agentProactive")!;
    const made = () => request<SkillView[]>("copilot.skill.list");

    // 1. Organization AI safety boundaries live in Step O4 (Features): preview without saving, then defer leaves server untouched.
    await featuresStep.click();
    const boundaries = page.getByRole("region", { name: "Organization AI safety boundaries" });
    await expect(boundaries).toBeVisible();
    await expect(boundaries).not.toContainText("Saved version");
    const orgProactive = boundaries.getByLabel("Proactive background check-ins");
    const orgAutonomy = boundaries.getByLabel("Agent autonomy ceiling");
    const initial = await personalRule();
    await orgProactive.selectOption("false");
    await expect(boundaries.getByRole("status")).toContainText("Off — agents only respond when asked");
    await page.getByRole("button", { name: "Later", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    expect(await personalRule()).toEqual(initial);
    expect(await made()).toEqual([]);

    // 2. Personal proactive choice on Step P2 (Meet your Workspace Agent) persists, then is overridden when org sets proactive Off.
    await agentStep.click();
    const personalGroup = page.getByRole("radiogroup", { name: "Let my agent work on its own" });
    const personalOn = personalGroup.getByRole("radio", { name: "On", exact: true });
    const personalOff = personalGroup.getByRole("radio", { name: "Off", exact: true });
    await expect(personalOn).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText("Following default (On · the workspace's default).")).toBeVisible();
    await personalOn.click();
    await expect.poll(async () => (await personalRule()).own).toBe(true);
    await expect(personalOn).toHaveAttribute("aria-checked", "true");

    // 3. Commit org proactive = false in Features step; concurrent edit conflict on autonomy surfaces cleanly with lock reason.
    await featuresStep.click();
    await expect(boundaries).toBeVisible();
    await orgProactive.selectOption("false");
    await expect(boundaries.getByRole("status")).toContainText("Off — agents only respond when asked");
    await page.getByRole("button", { name: /^Turn on \d+ features$/ }).click();
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    expect(await personalRule()).toMatchObject({ value: false, level: "organization", own: true, overridden: true });

    await featuresStep.click();
    await expect(boundaries).toBeVisible();
    await orgAutonomy.selectOption("suggest");
    await expect(boundaries.getByRole("status")).toContainText("Suggest only");
    await request("admin.setting.change", { key: "copilot.agentAutonomy", value: "forMe", expectedVersion: 0, lock: "Pilot team" });
    await page.getByRole("button", { name: /^Turn on \d+ features$/ }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(boundaries).toContainText("Pilot team");

    // 4. Back on Meet your Workspace Agent: personal "On" is now disabled by org limit, and SkillPickerModal enables a template idempotently.
    await agentStep.click();
    await expect(personalOn).toBeDisabled();
    await expect(personalOff).toHaveAttribute("aria-checked", "true");

    await page.getByRole("button", { name: "Choose skills…" }).click();
    const modal = page.getByRole("dialog", { name: "Choose agent skills" });
    await expect(modal).toBeVisible();
    const skillList = modal.getByRole("region", { name: "Available skills" });
    const toggle = skillList.getByRole("switch", { name: "Turn on Project summary" });
    await expect(toggle).toBeVisible();

    // The server has committed the file when the browser loses the first response; clicking again recovers idempotently.
    await page.route("**/workspace-api/capabilities/copilot.skill.create", async route => {
      const answer = await route.fetch();
      expect(answer.ok()).toBe(true);
      await route.abort();
    }, { times: 1 });
    await toggle.click();
    await expect.poll(async () => (await made()).length).toBe(1);
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(skillList.getByRole("switch", { name: "Turn off Project summary" })).toBeChecked();
    expect((await made()).map(({ template, state }) => [template, state])).toEqual([["project-summary", "on"]]);
    await modal.getByRole("button", { name: "Done", exact: true }).click();
    await expect(modal).toHaveCount(0);

    const preferences = page.getByRole("region", { name: "How should your agent work?" });
    await expect(preferences.getByRole("list", { name: "Active agent skills" })).toContainText("Project summary");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(preferences).toBeVisible();
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
    await test.info().attach("first-run-agent-preferences", { body: await preferences.screenshot(), contentType: "image/png" });
  } finally { await server.stop(); }
});
