import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { homeserver, MATRIX_KEY } from "../apps/api/src/chat-space-agent.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * Hosting and space-managing skills as people see them (AX4; docs/requirements-agent-host.md: AGH-020, AGH-021;
 * HAT-11, HAT-12; WSA-006): shipped "Host a meeting" and "Manage a space" skills in Admin › Apps › Skills, publishing
 * organization versions, selecting a version and adding instructions in Meet Host controls and Chat Space agent dialog,
 * and reverting to the shipped skills on unpublish.
 */

const MODULES = `${WITH_AI},rtc,meet,chat,knowledge,notifications`;

async function standIns() {
  const closing: (() => unknown)[] = [];
  const ctx = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const secret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(ctx, secret);
  const matrix = await homeserver(ctx);
  return {
    mediaUrl: media.url,
    mediaSecret: secret,
    matrixUrl: matrix,
    async close() { for (const close of closing) await close(); },
  };
}

async function signIn(page: Page, link: string) {
  await page.goto(link);
  await makeAdministrator(page);
  await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });
}

async function call<T = Record<string, unknown>>(page: Page, origin: string, id: string, input: object = {}): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

test("AX4: admin inspects shipped skills, publishes organization versions, and hosts/managers select them with extra instructions in Meet and Chat", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const deps = await standIns();
  const stub = await startModelStub();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: deps.mediaUrl,
    WORKSPACE_RTC_MEDIA_SECRET: deps.mediaSecret,
    WORKSPACE_CHAT_MATRIX_URL: deps.matrixUrl,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
  });

  try {
    await signIn(page, server.link);
    const currentAgent = await call<{ version: number }>(page, server.origin, "copilot.agent.get");
    await call(page, server.origin, "copilot.agent.update", { name: "Mochi", expectedVersion: currentAgent.version });
    // Connect the model stand-in and enable knowledge.answers so Chat space agents are enabled.
    const conn = await call<{ id: string }>(page, server.origin, "models.connection.create", {
      preset: "openai", name: "Chat", address: stub.url, key: STUB_KEY,
    });
    await call(page, server.origin, "models.connection.test", { id: conn.id });
    await call(page, server.origin, "models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnWithDefaults((id, input) => call(page, server.origin, id, input), ["knowledge.answers"]);

    // 1. Admin › Apps › Skills shows both shipped role skills with expandable instructions.
    await page.goto(`${server.origin}/#/admin/p/copilot.skills`);
    const rolesSection = page.getByRole("region", { name: "Hosting and managing skills" });
    await expect(rolesSection).toBeVisible({ timeout: 30_000 });

    const hostCard = rolesSection.getByRole("article", { name: "Host a meeting" });
    const spaceCard = rolesSection.getByRole("article", { name: "Manage a space" });
    await expect(hostCard).toContainText("Shipped");
    await expect(hostCard).toContainText("Host a meeting");
    await expect(spaceCard).toContainText("Shipped");
    await expect(spaceCard).toContainText("Manage a space");

    // Expand shipped instructions preview.
    await hostCard.getByText("View instructions").click();
    await expect(hostCard.locator(".cp-role-instructions")).toContainText("agenda");

    // 2. Publish an organization version for "Host a meeting" (HAT-11 safety moment) via Admin UI.
    await hostCard.getByRole("button", { name: "Publish organization version for Host a meeting" }).click();
    const hostForm = rolesSection.getByRole("form", { name: "Publish organization version: Host a meeting" });
    await expect(hostForm).toBeVisible();
    await expect(hostForm).toContainText("never widens what an agent may do");
    await hostForm.getByLabel("Name").fill("Acme meeting host");
    await hostForm.getByLabel("When it applies").fill("When hosting Acme team meetings.");
    await hostForm.getByLabel("Instructions").fill("Always open every meeting with a 30-second safety moment before covering the agenda.");
    await hostForm.getByRole("button", { name: "Publish for organization" }).click();

    await expect(page.getByRole("status")).toContainText("Published Acme meeting host");
    await expect(hostCard).toContainText("Organization version");
    await expect(hostCard).toContainText("Acme meeting host");

    // Also publish a second non-default hosting skill via API so Meet offers a version selector with 2 org choices,
    // and publish an organization version for "Manage a space" via Admin UI.
    const execPersonal = await call<{ id: string }>(page, server.origin, "copilot.skill.create", {
      name: "Executive briefing host",
      description: "Short executive briefing format.",
      instructions: "Lead with the decision required in the first two minutes.",
    });
    const execOrg = await call<{ id: string }>(page, server.origin, "copilot.skill.publish", {
      id: execPersonal.id, role: "host", defaultForRole: false,
    });

    await spaceCard.getByRole("button", { name: "Publish organization version for Manage a space" }).click();
    const spaceForm = rolesSection.getByRole("form", { name: "Publish organization version: Manage a space" });
    await spaceForm.getByLabel("Name").fill("Acme space manager");
    await spaceForm.getByLabel("When it applies").fill("When managing Acme team spaces.");
    await spaceForm.getByLabel("Instructions").fill("Greet new members warmly and keep pinned guidance concise.");
    await spaceForm.getByRole("button", { name: "Publish for organization" }).click();
    await expect(spaceCard).toContainText("Organization version");
    await expect(spaceCard).toContainText("Acme space manager");

    // Published skills table shows the role badges.
    const table = page.getByRole("table", { name: "Skills" });
    await expect(table).toContainText("Acme meeting host");
    await expect(table).toContainText("Acme space manager");

    // 3. Meet: host joins a call, appoints agent, sees Acme meeting host, switches to Executive briefing host + extra instructions!
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(page, server.origin, "meet.meeting.create", { title: "Ops Weekly" });
    await page.goto(new URL(meeting.link, server.origin).href);
    await page.getByRole("button", { name: "Join now" }).click();
    await expect(page.getByRole("button", { name: "Host controls" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Host controls" }).click();

    const controls = page.locator(".mh-controls");
    await expect(controls).toBeVisible();
    await controls.getByRole("button", { name: "Let my agent host" }).click();
    const skillSummary = controls.locator(".mh-skill summary");
    await expect(skillSummary).toContainText("Acme meeting host", { timeout: 15_000 });
    await expect(skillSummary).toContainText("Organization version");
    await skillSummary.click();

    const version = controls.getByLabel("Skill version");
    await expect(version).toBeVisible();
    await version.selectOption(execOrg.id);
    await controls.getByLabel("Extra instructions for this meeting").fill("Keep every item to five minutes.");
    await controls.getByRole("button", { name: "Save skill" }).click();
    await expect(controls.getByRole("status")).toContainText("Hosting skill updated.");
    await expect(skillSummary).toContainText("Executive briefing host");

    const callId = (await call<{ meeting: { call: { id: string } } }>(page, server.origin, "meet.meeting.get", { code: meeting.code })).meeting.call.id;
    const meetAgent = await call<{ skill?: { id: string; name: string }; settings?: { instructions?: string } }>(page, server.origin, "meet.agent.get", { call: callId });
    expect(meetAgent.skill?.name).toBe("Executive briefing host");
    expect(meetAgent.settings?.instructions).toBe("Keep every item to five minutes.");

    await controls.getByRole("button", { name: "Stop" }).click();

    // 4. Chat: manager opens Agent for this space, chooses org managing skill + extra instructions, appoints, and verifies persistence.
    const space = await call<{ id: string }>(page, server.origin, "chat.conversation.create", {
      kind: "space", name: "Engineering Ops", people: [],
    });
    await page.goto(`${server.origin}/#/chat/c/${space.id}`);
    await expect(page.locator(".ch-conversation-head h1")).toHaveText("Engineering Ops", { timeout: 30_000 });
    await page.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
    await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Agent for this space" }).click();

    const dialog = page.getByRole("dialog", { name: "Agent for this space" });
    await dialog.locator("summary").filter({ hasText: "Skills & tone" }).click();
    const skillSection = dialog.getByRole("region", { name: "Managing skill" });
    await expect(skillSection).toBeVisible();
    await expect(skillSection).toContainText("never widen what the agent may do");
    await skillSection.getByLabel("Extra instructions for this space").fill("Link the on-call handbook when incidents come up.");
    await dialog.getByRole("radio", { name: "Mochi, your agent" }).check();
    await dialog.getByRole("button", { name: "Appoint" }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Re-open Space agent dialog -> shows Acme space manager · Organization version and saved extra instructions!
    await page.getByRole("button", { name: /Mochi, this space/ }).click();
    const about = page.getByRole("dialog", { name: "About this agent" });
    await about.locator("summary").filter({ hasText: "Skills & tone" }).click();
    const aboutSkill = about.getByRole("region", { name: "Managing skill" });
    await expect(aboutSkill).toContainText("Acme space manager");
    await expect(aboutSkill).toContainText("Organization version");
    await expect(aboutSkill.getByLabel("Extra instructions for this space")).toHaveValue("Link the on-call handbook when incidents come up.");
    await about.getByRole("button", { name: "Close" }).click();

    // 5. Unpublish org role skills in Admin -> cards cleanly revert to Shipped!
    await page.goto(`${server.origin}/#/admin/p/copilot.skills`);
    for (const skillName of ["Acme meeting host", "Executive briefing host", "Acme space manager"]) {
      await page.getByRole("button", { name: `Unpublish ${skillName}` }).click();
    }
    await expect(hostCard).toContainText("Shipped", { timeout: 10_000 });
    await expect(spaceCard).toContainText("Shipped", { timeout: 10_000 });
  } finally {
    await server.stop();
    await stub.close();
    await deps.close();
  }
});
