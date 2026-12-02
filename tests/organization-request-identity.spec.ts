import { expect, test } from "@playwright/test";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";

test("a readable calendar approval shows the organization's current name and waiting face after a rename", async ({ page }, info) => {
  test.setTimeout(120_000);
  const server = await freshServer(WITH_AI + ",automation,calendar", "embedded");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.ok(), id + " " + await response.text()).toBe(true);
      return response.json();
    };
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { account } = await call("identity.serviceaccount.create", { name: "Atlas", purpose: "Review team calendar changes", responsible: principal.user.id });
    const face = { shape: "rocket", color: "#a8693f", eyes: "#202124" };
    const configured = await call("identity.serviceaccount.update", { id: account.id, expectedVersion: account.version, agentProfile: { face, persona: "warm" } });
    const calendar = await call("calendar.calendar.create", { name: "Team", timeZone: "UTC" });
    await call("calendar.access.share", { calendar: calendar.id, subject: { kind: "user", id: account.id }, level: "write" });
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "plan", version: "1.0.0", title: "Team planning" },
      do: [{ event: { call: "calendar.event.create:1@default", with: { calendar: calendar.id, title: "Planning", time: { kind: "allDay", start: "2027-01-12", end: "2027-01-13" } } } }],
    } });
    await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id, taskOwner: principal.user.id });
    const run = await call("automation.flow.run", { id: flow.id, mode: "live" });
    const pending = () => call("workspace.request.list", { role: "decider" }).then((items: WorkspaceRequest[]) => items.find(item => item.asker.id === account.id));
    await expect.poll(async () => {
      const request = await pending();
      if (request) return request.state;
      const current = await call("automation.run.get", { id: run.run });
      return JSON.stringify({ run: current.state, steps: current.steps });
    }, { timeout: 30000 }).toBe("waiting");
    await page.goto(new URL((await pending())!.link, server.origin).href);
    const header = page.getByRole("main").locator("header");
    await expect(page.getByText("Proposed time", { exact: true })).toBeVisible();
    await expect(page.getByText("Planning", { exact: true })).toBeVisible();
    await expect(page.getByText(/Jan 12, 2027.*All day/)).toBeVisible();
    await expect(header).toHaveText("Atlas");
    await expect(header.getByRole("img", { name: "Atlas" })).toHaveAttribute("data-state", "waiting");
    await expect(header.getByRole("img")).toHaveAttribute("data-shape", "rocket");
    const changed = { ...face, shape: "star" };
    await call("identity.serviceaccount.update", { id: account.id, expectedVersion: configured.version, name: "Orion", agentProfile: { face: changed, persona: "warm" } });
    await page.reload();
    await expect(header).toHaveText("Orion");
    await expect(header.getByRole("img", { name: "Orion" })).toHaveAttribute("data-shape", "star");
    await expect(page.getByRole("heading", { name: /Orion/ })).toBeVisible();
    await info.attach("organization-agent-approval", { body: await page.getByRole("main").screenshot(), contentType: "image/png" });
  } finally { await server.stop(); }
});
