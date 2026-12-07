import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * Work without a model (AP7; AGP-072, AGP-073, AGP-AT-01), as a person sees it. In an organization of her own, where
 * no AI feature was ever turned on, Hedy's outside agent makes a sheet and writes 12, 34 and a sum; she finds what it
 * did in My agents; Copilot tells her once, with the reason, that it cannot answer yet; and Admin › AI models shows
 * that the workspace made no model call, with this month's cost at nothing on every line. The server side of the same
 * scenario, over HTTP and MCP on both databases, is apps/api/src/no-model.test.ts.
 */

const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser); });
test.afterAll(() => closeAccounts(accounts));

/** An outside agent Hedy connects in one organization with the device flow, granted what its scopes cover. */
async function connect(hedy: Page, name: string, workspace: string) {
  const { client_id: client } = await (await hedy.request.post(api("oauth/register"), { data: { client_name: name, grant_types: [DEVICE, "refresh_token"] } })).json() as { client_id: string };
  const device = await (await hedy.request.post(api("oauth/device"), form({ client_id: client, scope: "read write" }))).json() as { device_code: string; user_code: string };
  const own = { headers: { origin: PAGE } };
  const asked = await (await hedy.request.post(api("oauth/request"), { ...own, data: { userCode: device.user_code, workspace } })).json() as { person: { id: string }; workspace: { id: string } };
  expect(asked.workspace.id).toBe(workspace);
  const approved = await hedy.request.post(api("oauth/consent"), { ...own, data: { userCode: device.user_code, approve: true, account: asked.person.id, workspace } });
  expect(approved.ok(), await approved.text()).toBe(true);
  const tokens = await (await hedy.request.post(api("oauth/token"), form({ grant_type: DEVICE, client_id: client, device_code: device.device_code }))).json() as { access_token: string };
  return tokens.access_token;
}

test("an outside agent makes a sheet where no model is configured; Copilot says it cannot answer yet, and no model was called", async ({ browser }) => {
  const [hedy] = accounts;
  const stamp = Date.now();
  const name = `OpenClaw ${stamp}`;
  const sheetName = `Totals ${stamp}`;
  // An organization of her own: nothing in it was ever turned on, so nothing in it can call a model.
  const made = await call<{ id: string }>(hedy, "organization.organization.create", { name: `Without a model ${stamp}` });
  try {
    await workIn(hedy, made.id);
    const features = await call<{ features: { id: string; enabled: boolean }[] }>(hedy, "models.feature.list");
    expect(features.features.filter((feature) => feature.enabled)).toEqual([]);

    // Her agent makes the sheet and reads back the sum, through the HTTP API with its own token.
    const agent = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${await connect(hedy, name, made.id)}` } })).request;
    const run = async <T>(id: string, input: object): Promise<T> => {
      const answer = await agent.post(api(`capabilities/${id}`), { data: input });
      expect(answer.ok(), await answer.text()).toBe(true);
      return await answer.json() as T;
    };
    const { id: sheet } = await run<{ id: string }>("office.document.create", { kind: "sheet", name: sheetName });
    await run("office.sheet.write", { id: sheet, cell: "A1", rows: [[12], [34], ["=SUM(A1:A2)"]] });
    expect((await run<{ values: unknown[][] }>("office.sheet.read", { id: sheet, range: "A3" })).values[0][0]).toBe(46);

    // My agents › Activity names the agent and what it did for her.
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/files");
    await hedy.getByRole("button", { name: /^Account: Hedy Lamarr/ }).click();
    await hedy.getByRole("link", { name: "My agents", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
    await expect(hedy.getByRole("region", { name, exact: true })).toBeVisible();
    await hedy.getByRole("tab", { name: "Activity", exact: true }).click();
    const did = hedy.getByRole("list", { name: "Activity", exact: true }).locator(".ma-task").filter({ hasText: name });
    await expect(did.first().locator("summary")).toContainText(`${name} did this for you`);
    await expect(did.filter({ hasText: sheetName }).first()).toBeVisible();

    // Copilot needs a model: it says so once, plainly, and the rest of the page goes on.
    await visit(hedy, "#/files");
    await hedy.locator('button[data-panel="copilot"]').click();
    const side = hedy.getByRole("complementary", { name: /^Ask / });
    const unavailable = side.getByRole("alert").filter({ hasText: "Copilot can't answer yet." });
    await expect(unavailable).toHaveCount(1);
    await expect(unavailable).toContainText("Admin");
    await expect(side.getByRole("textbox", { name: /^Ask / })).toBeDisabled();
    await test.info().attach("no-model-copilot-1440.png", { body: await hedy.screenshot(), contentType: "image/png" });
    await hedy.locator('button[data-panel="copilot"]').click();

    // Admin › AI models: no call was made, and this month's cost is nothing on every line (AGP-073).
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "AI models", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "AI models", level: 1 })).toBeVisible();
    await hedy.getByRole("tab", { name: "Usage", exact: true }).click();
    await expect(hedy.getByText("No model has been called yet.", { exact: true })).toBeVisible();
    await expect(hedy.getByText("Outside agents bring their own models", { exact: false })).toBeVisible();
    await expect(hedy.getByRole("combobox", { name: "Whose cost" })).toBeVisible();
    await hedy.getByRole("tab", { name: "Policies", exact: true }).click();
    const lines = hedy.getByRole("table", { name: "This month by whose cost it is" });
    await expect(lines.getByRole("row")).toHaveCount(7);
    for (const line of ["Conversations with Workspace Agents", "Workspace Agents on their own", "Meeting hosting agents", "Space managing agents", "The organization's agent", "Workspace services", "Sandbox replays"]) {
      await expect(lines.getByRole("row", { name: new RegExp(`^${line}`) })).toContainText("$0.00");
    }
    await test.info().attach("no-model-policies-1440.png", { body: await hedy.screenshot(), contentType: "image/png" });
  } finally {
    await workIn(hedy, "default");
  }
});
