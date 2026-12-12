import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, organizationName, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * My agents in the page (AP4; AGP-040 to AGP-044): from the account menu, a person finds every agent and app that
 * acts for them, with what each may do and what each did, by task; they undo an act where its capability declares an
 * undo, narrow a permission, take one back, after which the app's next call is refused, pause their own agent, and
 * disconnect the app. The ids on the page are the ones Admin's audit shows. The page holds at a phone's width. The
 * server side of the same scenarios, through HTTP and MCP on both databases, is apps/api/src/my-agents.test.ts.
 */

const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";
const item = (kind: string, ...actions: string[]) => ({ type: "open_workspace_grant", actions, resource: { kind } });

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(() => closeAccounts(accounts));

/** An outside agent Grace connects with two permissions, each on its own: making folders, and browsing files. */
async function connect(grace: Page, name: string) {
  const { client_id: client } = await (await grace.request.post(api("oauth/register"), { data: { client_name: name, grant_types: [DEVICE, "refresh_token"] } })).json() as { client_id: string };
  const device = await (await grace.request.post(api("oauth/device"), form({
    client_id: client, scope: "read write", authorization_details: JSON.stringify([item("drive.folder", "create"), item("drive.file", "reach")]),
  }))).json() as { device_code: string; user_code: string };
  const own = { headers: { origin: PAGE } };
  const asked = await (await grace.request.post(api("oauth/request"), { ...own, data: { userCode: device.user_code } })).json() as { person: { id: string }; workspace: { id: string } };
  const approved = await grace.request.post(api("oauth/consent"), { ...own, data: {
    userCode: device.user_code, approve: true, account: asked.person.id, workspace: asked.workspace.id, selected: [{ index: 0, duration: "P7D" }, { index: 1, duration: "P7D" }],
  } });
  expect(approved.ok(), await approved.text()).toBe(true);
  const tokens = await (await grace.request.post(api("oauth/token"), form({ grant_type: DEVICE, client_id: client, device_code: device.device_code }))).json() as { access_token: string };
  return { client, token: tokens.access_token };
}

const capability = (request: APIRequestContext, id: string, input: object) => request.post(api(`capabilities/${id}`), { data: input });

test("Grace sees what her agent may do and what it did, undoes an act, narrows and takes back permissions, and disconnects it", async ({ browser }) => {
  const [hedy, grace] = accounts;
  const stamp = Date.now();
  const name = `OpenClaw ${stamp}`;
  const folder = `Quotes ${stamp}`;
  const { token } = await connect(grace, name);
  const organization = await organizationName(grace);
  const agent = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } })).request;
  const made = await capability(agent, "drive.folder.create", { name: folder });
  expect(made.ok(), await made.text()).toBe(true);
  const { id: folderId } = await made.json() as { id: string };

  // From the account menu she opens My agents: the app is there, in her organization, with each permission on its own.
  await grace.setViewportSize({ width: 1440, height: 900 });
  await visit(grace, "#/files");
  await grace.getByRole("button", { name: /^Account: Grace Hopper/ }).click();
  await grace.getByRole("link", { name: "My agents", exact: true }).click();
  await expect(grace.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
  await expect(grace.getByRole("tab", { name: "Permissions", exact: true })).toHaveAttribute("aria-selected", "true");
  const connected = grace.getByRole("region", { name, exact: true });
  await expect(connected.getByText(`Connected app · In ${organization}`, { exact: true })).toBeVisible();
  const may = connected.getByRole("list", { name: `What ${name} may do`, exact: true });
  await expect(may.getByRole("listitem")).toHaveCount(2);
  const creating = may.getByRole("listitem").filter({ hasText: "Create all accessible folders" });
  await expect(creating.getByText("Granted by Grace Hopper", { exact: false })).toBeVisible();
  await expect(creating.getByText(/Ends .+ · Last used /)).toBeVisible();
  await expect(may.getByRole("listitem").filter({ hasText: "Browse all accessible files" }).getByText("Not used yet", { exact: false })).toBeVisible();
  // The rules that bound her agents are on the page, each with who set it.
  await expect(grace.getByRole("region", { name: "Rules for your agents", exact: true }).getByRole("listitem").first()).toBeVisible();
  await test.info().attach("my-agents-permissions-1440.png", { body: await grace.locator(".ca-page").screenshot(), contentType: "image/png" });

  // Activity says in a sentence what the agent did for her; opened, it says who, from where and under which grant.
  await grace.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(grace.getByRole("tab", { name: "Activity", exact: true })).toHaveAttribute("aria-selected", "true");
  const tasks = grace.getByRole("list", { name: "Activity", exact: true });
  const task = tasks.locator(".ma-task").filter({ hasText: folder });
  await expect(task.locator("summary")).toContainText(`${name} did this for you: Create ${folder}. It is done.`);
  await expect(task.locator("summary")).toContainText("Today at ");
  await task.locator("summary").click();
  const facts = task.locator(".ma-facts");
  await expect(facts).toContainText("Grace Hopper");
  await expect(facts).toContainText(name);
  await expect(facts).toContainText("A program (HTTP API)");
  const step = task.getByRole("list", { name: "Steps", exact: true }).getByRole("listitem");
  await expect(step).toHaveCount(1);
  await expect(step.locator(".ma-chip")).toHaveText("Done");
  await expect(step.getByText("drive.folder.create", { exact: true })).toBeVisible();
  await expect(step.getByRole("link", { name: `Open ${folder}`, exact: true })).toHaveAttribute("href", `/d/${folderId}`);
  await test.info().attach("my-agents-activity-1440.png", { body: await grace.locator(".ca-page").screenshot(), contentType: "image/png" });

  // The task, the operation and the grant on her page are the ones the administrators' audit shows (AGP-044).
  const taskId = (await facts.locator("dd code").last().textContent())!;
  const [, operationId, grantId] = await step.locator(".ma-ids dd code").allTextContents();
  // From here the task is found by its id: once the folder is in the trash, the page no longer names it.
  const undone = tasks.locator(".ma-task").filter({ has: grace.locator(".ma-facts code", { hasText: taskId }) }).getByRole("list", { name: "Steps", exact: true }).getByRole("listitem");
  const [record] = await call<{ task: string; operationId: string; delegation: { grant: string }; capability: string }[]>(hedy, "admin.audit.list", { operation: operationId });
  expect([record.task, record.operationId, record.delegation.grant, record.capability]).toEqual([taskId, operationId, grantId, "drive.folder.create"]);
  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Reporting", "Audit and investigation");
  await hedy.getByRole("button", { name: "More filters", exact: true }).click();
  await hedy.getByLabel("Operation", { exact: true }).fill(operationId);
  const audited = hedy.getByRole("table", { name: "Audit and investigation" }).getByRole("row").filter({ hasText: "drive.folder.create" });
  await expect(audited).toHaveCount(1);
  await expect(audited.getByRole("button", { name: `Task ${taskId}`, exact: true })).toBeVisible();
  await expect(audited.getByRole("button", { name: `Grant ${grantId}`, exact: true })).toBeVisible();

  // She undoes it: the capability declares an undo, so the folder goes to the trash and the step says it was undone.
  await step.getByRole("button", { name: `Undo: Create ${folder}`, exact: true }).click();
  await expect(undone.locator(".ma-chip")).toHaveText("Undone");
  await expect(undone.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
  expect((await call<{ id: string }[]>(grace, "drive.file.list")).some((file) => file.id === folderId)).toBe(false);

  // At a phone's width the page keeps its tabs, the task stays open and nothing runs off the side.
  await grace.setViewportSize({ width: 390, height: 844 });
  await expect(grace.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  await expect(grace.getByRole("tab", { name: "Activity", exact: true })).toBeVisible();
  await expect(undone.locator(".ma-chip")).toHaveText("Undone");
  expect(await grace.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await test.info().attach("my-agents-activity-390.png", { body: await grace.locator(".ca-page").screenshot(), contentType: "image/png" });
  await grace.getByRole("tab", { name: "Permissions", exact: true }).click();
  await expect(connected).toBeVisible();
  expect(await grace.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await test.info().attach("my-agents-permissions-390.png", { body: await grace.locator(".ca-page").screenshot(), contentType: "image/png" });

  // Still on the phone, she narrows one permission, so that it asks her each time, and takes the other back.
  await connected.getByRole("button", { name: `Narrow for ${name} in ${organization}: Browse all accessible files`, exact: true }).click();
  const narrowing = grace.getByRole("dialog", { name: "Narrow this permission" });
  await narrowing.getByRole("checkbox", { name: "Ask me before each use" }).check();
  await narrowing.getByRole("button", { name: "Save", exact: true }).click();
  await expect(narrowing).toHaveCount(0);
  await expect(may.getByRole("listitem").filter({ hasText: "Browse all accessible files" }).getByText("Asks you before each use", { exact: true })).toBeVisible();
  await connected.getByRole("button", { name: `Take back from ${name} in ${organization}: Create all accessible folders`, exact: true }).click();
  await expect(may.getByRole("listitem")).toHaveCount(1);
  await expect(connected.getByText("1 permission ended or taken back", { exact: true })).toBeVisible();

  // The agent's next call is refused, with the way out, and her activity says so.
  await grace.setViewportSize({ width: 1440, height: 900 });
  const refused = await capability(agent, "drive.folder.create", { name: `${folder} again` });
  expect(refused.status()).toBe(403);
  expect((await refused.json() as { detail: { resolution: string } }).detail.resolution).toBe("approve_yourself");
  await grace.getByRole("tab", { name: "Activity", exact: true }).click();
  const latest = tasks.locator(".ma-task").first();
  await expect(latest.locator("summary")).toContainText("One step was refused.");
  await expect(latest.locator("summary .ma-chip")).toHaveText("Refused");
  await latest.locator("summary").click();
  await expect(latest.getByText("You have not allowed this.", { exact: true })).toBeVisible();
  await expect(latest.getByRole("button", { name: /^Undo/ })).toHaveCount(0);

  // Her own Workspace Agent is listed too, and she pauses and resumes it; what the app did stays in Activity.
  // Her agent's account is made at her first use of it: the page, opened again, lists it.
  const own = await call<{ id: string; name: string; face: { shape: string } }>(grace, "copilot.agent.get");
  await visit(grace, "#/agents");
  const inside = grace.getByRole("region", { name: `${own.name} Your Workspace Agent · In ${organization}`, exact: true });
  const face = inside.getByRole("img", { name: own.name, exact: true });
  await expect(face).toHaveAttribute("data-seed", own.id);
  await expect(face).toHaveAttribute("data-shape", own.face.shape);
  await inside.getByRole("button", { name: `Pause ${own.name}`, exact: true }).click();
  await expect(inside.locator(".ma-chip")).toHaveText("Paused");
  await inside.getByRole("button", { name: `Resume ${own.name}`, exact: true }).click();
  await expect(inside.locator(".ma-chip")).toHaveText("Active");

  // She disconnects the app: its token stops, and what it did is still in her activity.
  await connected.getByRole("button", { name: `Disconnect ${name} in ${organization}`, exact: true }).click();
  await expect(connected).toHaveCount(0);
  expect((await agent.get(api("files"))).status()).toBe(401);
  await grace.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(tasks.locator(".ma-task").filter({ hasText: name }).first()).toBeVisible();
});

test("an administrator reads what a service account did from where service accounts are managed", async ({ browser }) => {
  const [hedy] = accounts;
  const stamp = Date.now();
  const name = `Report robot ${stamp}`;
  const responsible = (await (await hedy.request.get(api("session"))).json() as { principal: { user: { id: string } } }).principal.user.id;
  const made = await call<{ account: { id: string }; credential: { secret: string } }>(hedy, "identity.serviceaccount.create", { name, purpose: "Makes the weekly report", responsible });
  const tokens = await (await hedy.request.post(api("oauth/token"), form({ grant_type: "client_credentials", client_id: made.account.id, client_secret: made.credential.secret }))).json() as { access_token: string };
  const robot = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokens.access_token}` } })).request;
  // It has no access to anything yet, so what it tries is refused, and that is what its activity says.
  expect((await capability(robot, "drive.file.trash", { id: "no-such-file" })).ok()).toBe(false);

  await hedy.setViewportSize({ width: 1440, height: 900 });
  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Security", "Access policies", "App access control");
  await hedy.getByRole("button", { name: `Activity of ${name}`, exact: true }).click();
  const dialog = hedy.getByRole("dialog", { name: `Activity of ${name}` });
  const tasks = dialog.getByRole("list", { name: `Activity of ${name}`, exact: true });
  await expect(tasks.locator(".ma-task").first().locator("summary")).toContainText(`${name} did this for the organization`);
  await tasks.locator(".ma-task").first().locator("summary").click();
  await expect(tasks.locator(".ma-task").first().locator(".ma-facts")).toContainText("The organization");
  // Nothing is undone from an administrator's view of the organization's own agent.
  await expect(dialog.getByRole("button", { name: /^Undo/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("Grace sees where her agent is appointed, with what it does there and when it ends, and revokes it (AX1; AGH-005, AGP-041)", async () => {
  const [, grace] = accounts;
  const stamp = Date.now();
  // A place's module appoints in MA1 and CA1; until then the tests' own route appoints her agent to a meeting, in person.
  const made = await grace.request.post(api("testing/delegations"), { headers: { origin: PAGE }, data: { place: { type: "rtc.call", id: `call-${stamp}` }, role: "host" } });
  expect(made.ok(), await made.text()).toBe(true);
  const appointment = await made.json() as { id: string; agent: { name: string } };
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await grace.setViewportSize(size);
    await visit(grace, "#/agents");
    const card = grace.getByRole("region", { name: "Appointments" });
    await expect(card).toBeVisible();
    const row = card.locator(`[data-appointment="${appointment.id}"]`);
    await expect(row).toContainText("Hosts a meeting");
    await expect(row).toContainText("Appointed by you");
    await expect(row).toContainText("Ends");
    await test.info().attach(`my-agents-appointments-${size.width}.png`, { body: await card.screenshot(), contentType: "image/png" });
  }
  await grace.setViewportSize({ width: 1440, height: 900 });
  const card = grace.getByRole("region", { name: "Appointments" });
  await card.getByRole("button", { name: `Revoke ${appointment.agent.name}'s appointment to a meeting` }).click();
  // Revoked, it is listed among those that ended, with why.
  await expect(card.locator(`[data-appointment="${appointment.id}"]`).getByRole("button")).toHaveCount(0);
  await card.getByText(/appointments? ended/).first().click();
  await expect(card.locator(`[data-appointment="${appointment.id}"]`)).toContainText("revoked");
  const listed = await call<{ appointments: { id: string; ended?: string }[] }>(grace, "identity.delegation.list", {});
  expect(listed.appointments.find((each) => each.id === appointment.id)?.ended).toBe("stopped");
});
