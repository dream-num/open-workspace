import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";
import { turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

function capabilities(page: Page, origin: string) {
  return async (id: string, input: object = {}) => {
    const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
    if (!response.ok()) throw new Error(`${id} returned ${response.status()}: ${await response.text()}`);
    return response.json();
  };
}

async function signUp(partner: Page, link: string) {
  await partner.goto(link);
  await partner.getByLabel("Your name").fill("Bob Partner");
  const password = partner.getByRole("button", { name: "Use a password instead" });
  if (await password.isVisible()) await password.click();
  await partner.getByLabel("Create a password").fill("orchard river pebble silver");
  await partner.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
  await partner.getByRole("button", { name: "Create account" }).click();
  await expect(partner.getByRole("heading", { name: "Welcome, Bob Partner" })).toBeVisible();
  await expect(partner).toHaveURL(/#\/welcome\/default$/);
}

test("SUT-08: a new partner meets their own agent and opens the inviter's shared document", async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,features,models,copilot`, "embedded");
  const model = await startModelStub();
  const partner = await browser.newPage();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = capabilities(page, server.origin);
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Partner model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    await call("admin.setting.change", { key: "organization.welcomeLine", value: "Welcome to the support team.", expectedVersion: 0 });
    const source = await call("copilot.skill.create", { name: "Team handover", description: "Prepare a weekly handover.", instructions: "Summarize the week's unresolved questions." });
    await call("copilot.skill.publish", { id: source.id });
    await page.goto(server.origin + "/#/admin/p/copilot.skills");
    const introduce = page.getByRole("checkbox", { name: "Introduce Team handover to new members" });
    await introduce.check();
    await expect(introduce).toBeChecked();
    await expect(introduce).toBeEnabled();
    const doc = await call("office.document.create", { kind: "doc", name: "Partner brief" });
    await call("drive.access.grant", { id: doc.id, subject: { kind: "members" }, role: "editor" });
    const invite = await call("organization.invitation.create", { email: "bob@example.test", link: true, destination: { type: "drive.file", id: doc.id } });
    const address = `${server.origin}/#/file/${doc.id}`;
    await page.goto(address);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await signUp(partner, invite.link);
    await partner.reload();
    await expect(partner.getByText("Welcome to the support team.", { exact: true })).toBeVisible();
    const skills = partner.getByRole("region", { name: "Skills from your organization" });
    await expect(skills.getByRole("listitem")).toHaveCount(1);
    await expect(skills).toContainText("Team handover");
    const own = await partner.request.post(`${server.origin}/workspace-api/capabilities/copilot.agent.get`, { data: {} });
    expect(own.ok()).toBe(true);
    await expect(partner.getByText((await own.json()).label, { exact: true })).toBeVisible();
    await info.attach("member-welcome", { body: await partner.screenshot(), contentType: "image/png" });
    await partner.setViewportSize({ width: 390, height: 844 });
    const enter = partner.getByRole("button", { name: "Enter workspace" });
    await expect(enter).toBeInViewport();
    await info.attach("member-welcome-phone", { body: await partner.screenshot(), contentType: "image/png" });
    // A reply for a welcome someone already left cannot take over the page they chose.
    const lookup = "**/workspace-api/capabilities/organization.invitation.arrival";
    let held!: () => void, release!: () => void;
    const arrived = new Promise<void>(resolve => { held = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    await partner.route(lookup, async request => {
      const response = await request.fetch();
      held();
      await resume;
      await request.fulfill({ response });
    }, { times: 1 });
    await enter.click();
    await arrived;
    await partner.evaluate(() => { window.location.hash = "#/files"; });
    const delivered = partner.waitForResponse(response => response.url().endsWith("/organization.invitation.arrival"));
    release();
    await (await delivered).finished();
    await expect(enter).toHaveCount(0);
    await expect(partner).toHaveURL(`${server.origin}/#/files`);
    await partner.goto(`${server.origin}/#/welcome/default`);
    await partner.getByRole("button", { name: "Enter workspace" }).click();
    await expect(partner).toHaveURL(address);
    await expect(partner).toHaveTitle(/Partner brief/);
    await expect(partner.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await expect(page).toHaveURL(address);
    await expect(page.locator("canvas:visible").first()).toBeVisible();
  } finally {
    await partner.close();
    await model.close();
    await server.stop();
  }
});


test("SUT-08, SUT-10: a member enters the invited Chat space only after it is shared, without a model", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(`${CORE},files,drive,chat`, "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const partner = await browser.newPage();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    const call = capabilities(page, server.origin);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeHidden();
    await expect.poll(async () => (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()).principal?.workspace?.name).toBe("Analytical Engines");
    const room = await call("chat.conversation.create", { kind: "space", name: "Partner room", people: [] });
    const target = { type: "chat.conversation", id: room.id };
    const invite = await call("organization.invitation.create", { email: "bob@example.test", link: true, destination: target });
    await signUp(partner, invite.link);
    const my = capabilities(partner, server.origin);
    await expect(partner.locator(".cp-agent-intro")).toHaveCount(0);
    expect(await my("organization.invitation.arrival")).toEqual({ workspace: "default" });
    const bob = (await (await partner.request.get(`${server.origin}/workspace-api/session`)).json()).principal.user.id;
    await call("chat.member.add", { conversation: room.id, people: [bob] });
    expect(await my("organization.invitation.arrival")).toEqual({ workspace: "default", destination: target });
    await call("chat.message.send", { conversation: room.id, text: "See you in our shared room." });
    await page.goto(`${server.origin}/#/chat/c/${room.id}`);
    await expect(page.getByText("See you in our shared room.", { exact: true }).first()).toBeVisible();
    await partner.getByRole("button", { name: "Enter workspace" }).click();
    await expect(partner).toHaveURL(`${server.origin}/#/chat/c/${room.id}`);
    await expect(partner.getByText("See you in our shared room.", { exact: true }).first()).toBeVisible();
  } finally {
    await partner.close();
    await server.stop();
    await matrix.close();
  }
});
