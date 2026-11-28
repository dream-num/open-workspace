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
  const server = await freshServer(`${CORE},files,drive,office,exchange,features,models,copilot,todos`, "embedded");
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
    await call("models.default.set", { kind: "fast", model: { connection: connection.id, model: "gpt-4.1-mini" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]);
    await call("copilot.agent.get");
    await call("copilot.policy.update", { key: "copilot.agentProactive", value: true, expectedVersion: 0 });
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
    const invited = async () => (await call("workspace.request.list", { role: "decider" })).filter((item: { capability?: string }) => item.capability === "todos.item.create");
    expect(await invited()).toHaveLength(0);
    await partner.goto(`${server.origin}/#/welcome/default`);
    await partner.getByRole("button", { name: "Enter workspace" }).click();
    await expect(partner).toHaveURL(address);
    await expect(partner).toHaveTitle(/Partner brief/);
    await expect(partner.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await expect(page).toHaveURL(address);
    await expect(page.locator("canvas:visible").first()).toBeVisible();
    const present = partner.getByRole("button", { name: "People in this file (1)" });
    await expect(present).toBeVisible({ timeout: 15_000 });
    await present.click();
    await expect(partner.getByRole("list", { name: "Other people in this file" }).getByText("Ada Lovelace", { exact: true })).toBeVisible();
    const alsoHere = page.getByRole("button", { name: "People in this file (1)" });
    await alsoHere.click();
    await expect(page.getByRole("list", { name: "Other people in this file" }).getByText("Bob Partner", { exact: true })).toBeVisible();
    await info.attach("collaborators-in-the-invited-document", { body: await page.screenshot(), contentType: "image/png" });
    await partner.goto("about:blank");
    await expect(alsoHere).toHaveCount(0);
    await page.goto(server.origin + "/#/agent");
    const proposal = page.locator(".ag-proposal[data-capability='todos.item.create']");
    await expect(proposal).toContainText("Choose our first next step together", { timeout: 25_000 });
    expect(await invited()).toHaveLength(1);
    const memberCall = capabilities(partner, server.origin);
    const shared = async () => (await memberCall("todos.item.list")).items.filter((item: { title: string }) => item.title === "Choose our first next step together");
    expect(await shared()).toHaveLength(0);
    await proposal.getByRole("link", { name: "Open the request" }).click();
    await page.getByRole("button", { name: /^Allow this once/ }).click();
    await expect.poll(async () => (await shared()).length, { timeout: 20_000 }).toBe(1);
    expect((await shared())[0].source).toMatchObject({ type: "drive.file", id: doc.id, available: true });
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
    const reply = partner.getByRole("textbox", { name: "Message", exact: true });
    await reply.fill("I can see you in the shared room.");
    await reply.press("Enter");
    await expect(page.getByText("I can see you in the shared room.", { exact: true }).first()).toBeVisible();
    await expect.poll(async () => (await call("admin.event.list", { type: "organization.invitation.entered", limit: 20 }))
      .filter((event: { type: string; subject: string }) => event.type === "organization.invitation.entered" && event.subject === bob).length).toBe(1);
  } finally {
    await partner.close();
    await server.stop();
    await matrix.close();
  }
});
