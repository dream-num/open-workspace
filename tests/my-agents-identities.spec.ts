import { expect, test } from "@playwright/test";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

test("My agents shows the person's two same-named agents with their own faces and workspace controls", async ({ page }, info) => {
  const server = await freshServer(WITH_AI);
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = async (operation: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + operation, { data: input });
      expect(response.ok(), operation + " " + await response.text()).toBe(true);
      return response.json();
    };
    const configure = async (shape: string, color: string) => {
      const current = await call("copilot.agent.get");
      return call("copilot.agent.update", { name: "Juniper", face: { shape, color, eyes: "#202124" }, expectedVersion: current.version });
    };
    const first = await configure("book", "#14b3a5");
    const secondOrg = await call("organization.organization.create", { name: "Research" });
    const switchTo = (workspace: string) => page.request.put(server.origin + "/workspace-api/session/workspace", { data: { workspace } });
    expect((await switchTo(secondOrg.id)).ok()).toBe(true);
    const second = await configure("bunny", "#9334e6");
    expect(first.id).not.toBe(second.id);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/agents");
    const card = (agent: string, organization: string) =>
      page.getByRole("region", { name: `${agent} Your Workspace Agent · In ${organization}`, exact: true });
    const firstCard = card("Juniper", "Analytical Engines");
    const secondCard = card("Juniper", "Research");
    const firstFace = firstCard.getByRole("img", { name: "Juniper" });
    const secondFace = secondCard.getByRole("img", { name: "Juniper" });
    await expect(firstFace).toHaveAttribute("data-seed", first.id);
    await expect(firstFace).toHaveAttribute("data-shape", "book");
    await expect(secondFace).toHaveAttribute("data-seed", second.id);
    await expect(secondFace).toHaveAttribute("data-shape", "bunny");
    await expect(firstCard.getByRole("button", { name: "Pause Juniper" })).toHaveCount(0);
    await expect(secondFace.locator("canvas")).toHaveCount(1);
    await secondCard.getByRole("button", { name: "Pause Juniper" }).click();
    await expect(secondFace).toHaveAttribute("data-state", "waiting");
    await expect(secondFace).toHaveAttribute("data-still", "true");
    await expect(firstCard.getByText("Active", { exact: true })).toBeVisible();
    await secondCard.getByRole("button", { name: "Resume Juniper" }).click();
    await expect(secondCard.getByText("Active", { exact: true })).toBeVisible();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(firstFace).toHaveAttribute("data-still", "true");
    await expect(secondFace).toHaveAttribute("data-still", "true");
    await info.attach("own-agents-in-two-organizations", { body: await page.locator(".ma-page").screenshot(), contentType: "image/png" });
    await call("copilot.agent.update", { name: "Clover", expectedVersion: second.version });
    await expect(card("Clover", "Research").getByRole("img", { name: "Clover" })).toHaveAttribute("data-seed", second.id);
    await expect(firstFace).toHaveAttribute("data-shape", "book");
  } finally { await server.stop(); }
});
