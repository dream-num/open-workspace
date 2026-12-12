import { expect, test, type Page } from "@playwright/test";
import { expandAdmin, openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn, workTogetherInNewOrganization } from "./support/accounts";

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
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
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
    await openAdminPage(hedy, "Apps", "AI & knowledge", "AI models and policies");
    await expect(hedy.getByRole("heading", { name: "AI models and policies", level: 1 })).toBeVisible();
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

test("BP70 Part P.3 without a model: AI pages/tabs hidden, approval due today P0 without Ask the secretary, cert incident diagnosis notice, and outside-agent pending change UI", async ({ browser }) => {
  const [hedy, grace] = accounts;
  const stamp = Date.now();
  const agentName = `PendingBot ${stamp}`;
  const sheetName = `Pending Review ${stamp}`;
  let createdSheetId: string | undefined;
  let openedCertIncidentId: string | undefined;
  let originalWorktreeEnabled: boolean | undefined;
  let originalAllowP0OutsideHours: boolean | undefined;
  let worktreeVersion = 0;

  await hedy.setViewportSize({ width: 1440, height: 900 });
  // An open mail incident in the shared workspace would absorb the TLS signal during correlation.
  const workspace = await workTogetherInNewOrganization(hedy, grace, `Without a model P.3 ${stamp}`);

  // Confirm clean no-model state on the accounts server before asserting UI hiding.
  const connections = await call<{ id: string }[]>(hedy, "models.connection.list");
  expect(connections).toEqual([]);
  const session = await (await hedy.request.get(api("session"))).json() as { modelsConfigured?: boolean; principal?: { user?: { id: string } } };
  expect(session.modelsConfigured).toBe(false);
  const hedyUserId = session.principal?.user?.id;
  expect(hedyUserId).toBeTruthy();

  try {
    // 1. Account menu hides "What of my work was used for learning"; deep-linking `#/my-learning` renders clean no-model notice.
    await visit(hedy, "#/files");
    await hedy.getByRole("button", { name: /^Account: Hedy Lamarr/ }).click();
    await expect(hedy.getByRole("link", { name: "My agents", exact: true })).toBeVisible();
    await expect(hedy.getByRole("link", { name: "What of my work was used for learning", exact: true })).toHaveCount(0);

    await visit(hedy, "#/my-learning");
    await expect(hedy.getByTestId("my-learning-no-model")).toBeVisible();
    await expect(hedy.getByRole("region", { name: "Your privacy opt-out choices" })).toHaveCount(0);
    await expect(hedy.getByTestId("my-feedback-requests-toggle")).toHaveCount(0);
    await expect(hedy.getByTestId("my-feedback-list")).toHaveCount(0);
    await expect(hedy.getByTestId("ai-disclosure-own-view-card")).toBeVisible();

    // 2. Admin nav hides Processes, Skills, Workspace Agent, Setup help; AI models hides Roles, Learning, Releases tabs.
    await visit(hedy, "#/admin");
    const adminNav = await expandAdmin(hedy, "Apps", "AI & knowledge");
    await expect(adminNav.getByRole("link", { name: "AI models and policies", exact: true })).toBeVisible();
    await expect(adminNav.getByRole("link", { name: "Processes", exact: true, includeHidden: true })).toHaveCount(0);
    await expect(adminNav.getByRole("link", { name: "Skills", exact: true, includeHidden: true })).toHaveCount(0);
    await expect(adminNav.getByRole("link", { name: "Workspace Agent", exact: true, includeHidden: true })).toHaveCount(0);
    await expect(adminNav.getByRole("link", { name: "Setup help", exact: true, includeHidden: true })).toHaveCount(0);

    await adminNav.getByRole("link", { name: "AI models and policies", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "AI models and policies", level: 1 })).toBeVisible();
    const tablist = hedy.getByRole("tablist", { name: "AI models and policies" });
    await expect(tablist.getByRole("tab", { name: "Connections", exact: true })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: "Models", exact: true })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: "Features", exact: true })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: "Policies", exact: true })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: "Usage", exact: true })).toBeVisible();
    await expect(tablist.getByRole("tab", { name: "Roles", exact: true })).toHaveCount(0);
    await expect(tablist.getByRole("tab", { name: "Learning", exact: true })).toHaveCount(0);
    await expect(tablist.getByRole("tab", { name: "Releases", exact: true })).toHaveCount(0);

    // Features tab hides "Quick set-up" and "Manage roles" when no model is configured.
    await tablist.getByRole("tab", { name: "Features", exact: true }).click();
    await expect(hedy.getByRole("button", { name: "Quick set-up", exact: true })).toHaveCount(0);
    await expect(hedy.getByRole("link", { name: "Manage roles", exact: true })).toHaveCount(0);

    // Copilot hides Skills tab and Daily briefing mode when no model is configured.
    await visit(hedy, "#/copilot");
    await expect(hedy.getByRole("tab", { name: "Skills", exact: true })).toHaveCount(0);
    await expect(hedy.getByRole("tab", { name: "Daily briefing", exact: true })).toHaveCount(0);

    // Deep-linking to hidden pages/tabs shows clean no-model notices (never empty/broken dashboards).
    await visit(hedy, "#/admin/p/models.ai/learning");
    await expect(hedy.getByTestId("models-tab-no-model")).toBeVisible();
    await visit(hedy, "#/admin/p/models.ai/feedback");
    await expect(hedy.getByTestId("models-tab-no-model")).toBeVisible();
    await visit(hedy, "#/admin/p/models.processes");
    await expect(hedy.getByTestId("admin-no-model-page")).toBeVisible();

    // Requirement W: AI disclosure page shows no-model notice while File Provenance Inspector stays active.
    await visit(hedy, "#/admin/p/models.disclosure");
    await expect(hedy.getByTestId("ai-disclosure-no-model-notice")).toBeVisible();
    await expect(hedy.getByTestId("ai-disclosure-inspect-id")).toBeVisible();

    // 3. Part K: Approval due today appears as a P0 card; Attention detail panel hides "Ask the secretary".
    // Opt into outside-hours P0 cards for deterministic 24/7 execution (restored in finally) and clear stale notifications.
    const existingPrefs = await call<{ allowP0OutsideHours: boolean }>(hedy, "notifications.attention.preferences.get", {});
    originalAllowP0OutsideHours = existingPrefs.allowP0OutsideHours;
    if (!originalAllowP0OutsideHours) {
      await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
    }
    const existingNotifs = await call<{ notifications: { id: string }[] }>(hedy, "notifications.notification.list", { limit: 100 });
    if (existingNotifs.notifications.length > 0) {
      await call(hedy, "notifications.notification.remove", { ids: existingNotifs.notifications.map((n) => n.id) });
    }
    const tpl = await call<{ id: string }>(hedy, "approvals.template.create", {
      name: `Urgent Sign-off ${stamp}`,
      category: "finance",
      formSchema: { fields: [{ id: "amount", label: "Amount", type: "short_text", required: true }] },
      chainSpec: {
        nodes: [{ id: "s1", kind: "step", label: "Owner sign-off", mode: "any_one", target: { kind: "users", userIds: [hedyUserId!] } }],
      },
      specialCases: { timeouts: { escalateAfterHours: 1 } },
      publish: true,
    });
    const approvalTitle = `Budget Due Today ${stamp}`;
    await call<{ id: string }>(grace, "approvals.request.create", {
      templateId: tpl.id,
      title: approvalTitle,
      formValues: { amount: "$1,800" },
    });

    await visit(hedy, "#/notifications");
    const p0Card = hedy.getByTestId("attention-card");
    await expect(p0Card).toBeVisible({ timeout: 15_000 });
    await expect(p0Card).toHaveAttribute("data-level", "P0");
    await expect(p0Card).toContainText(approvalTitle);
    await p0Card.getByRole("button", { name: "View details", exact: true }).click();
    const detailPanel = hedy.getByTestId("attention-detail-panel");
    await expect(detailPanel).toBeVisible();
    await expect(detailPanel).toContainText("P0");
    await expect(detailPanel.getByTestId("attention-detail-ask-secretary")).toHaveCount(0);

    // 4. Part O: Certificate near expiry opens incident in Alert Center; no "Ask the secretary" buttons; clear no-model diagnosis notice.
    await call(hedy, "admin.patrol.run", { certificateDaysRemaining: 2 });
    const certIncidents = await call<{ id: string; title: string; state: string }[]>(hedy, "admin.incident.list", { component: "certificates" });
    const certIncident = certIncidents.find((entry) => entry.state !== "resolved");
    expect(certIncident).toBeTruthy();
    openedCertIncidentId = certIncident!.id;

    await visit(hedy, "#/admin/p/console.alerts");
    await expect(hedy.getByTestId("aiops-no-model-notice")).toBeVisible();
    await expect(hedy.getByRole("button", { name: "Ask the secretary" })).toHaveCount(0);
    const incRow = hedy.locator(`tr[data-incident-id="${openedCertIncidentId}"]`);
    await expect(incRow).toBeVisible();
    await incRow.getByRole("button", { name: "Inspect & diagnose", exact: true }).click();
    const diagNotice = hedy.getByTestId("aiops-diagnosis-no-model-notice");
    await expect(diagNotice).toBeVisible();
    await expect(diagNotice).toContainText(/no AI model is configured/i);
    await expect(hedy.getByRole("button", { name: "Ask the secretary" })).toHaveCount(0);

    // 5. Part N: Outside agent staged sheet edit -> reachable in My agents › Pending changes -> inspect & confirm in UI without any model!
    const allSettings = await call<{ key: string; effective: { value?: unknown }; own?: { value?: unknown; version: number } }[]>(
      hedy,
      "admin.setting.list",
      { scope: "organization" },
    );
    const wtSetting = allSettings.find((s) => s.key === "features.worktree.enabled");
    originalWorktreeEnabled = Boolean(wtSetting?.own?.value ?? wtSetting?.effective.value);
    worktreeVersion = wtSetting?.own?.version ?? 0;
    if (!originalWorktreeEnabled) {
      await call(hedy, "admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: worktreeVersion });
      worktreeVersion += 1;
    }

    const sheet = await call<{ id: string }>(hedy, "office.document.create", {
      kind: "sheet",
      name: sheetName,
      rows: [["Item", "Qty"], ["Chairs", 10]],
    });
    createdSheetId = sheet.id;
    await call(hedy, "office.review.update", { id: sheet.id, expectedVersion: 0, enabled: true });

    const outsideAgent = (await browser.newContext({
      extraHTTPHeaders: { Authorization: `Bearer ${await connect(hedy, agentName, workspace)}` },
    })).request;
    const writeRes = await outsideAgent.post(api("capabilities/office.sheet.write"), {
      data: { id: sheet.id, cell: "A3", rows: [["Desks", 25]] },
    });
    expect(writeRes.ok(), await writeRes.text()).toBe(true);

    // Main sheet stays untouched until Hedy confirms via My agents › Pending changes!
    const beforeConfirm = await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: sheet.id });
    expect(JSON.stringify(beforeConfirm.values)).not.toContain("Desks");

    await visit(hedy, "#/agents/pending");
    const pendingCard = hedy.getByTestId("agents-pending-changes").locator("li[data-pending-id]", { hasText: sheetName }).first();
    await expect(pendingCard).toBeVisible();
    const pendingId = await pendingCard.getAttribute("data-pending-id");
    expect(pendingId).toBeTruthy();

    await pendingCard.getByTestId(`agents-pending-details-${pendingId}`).click();
    await expect(pendingCard.getByTestId(`agents-pending-detail-${pendingId}`)).toBeVisible();
    await pendingCard.getByTestId(`agents-pending-confirm-${pendingId}`).click();
    await expect(hedy.getByTestId("agents-pending-changes").getByRole("status")).toContainText("Change confirmed and applied.");

    const afterConfirm = await call<{ values: unknown[][] }>(hedy, "office.sheet.read", { id: sheet.id });
    expect(JSON.stringify(afterConfirm.values)).toContain("Desks");
    expect(JSON.stringify(afterConfirm.values)).toContain("25");
  } finally {
    if (openedCertIncidentId) {
      await call(hedy, "admin.incident.resolve", { id: openedCertIncidentId, summary: "E2E cleanup" }).catch(() => undefined);
    }
    if (createdSheetId) {
      await hedy.request.patch(api(`files/${createdSheetId}`), { data: { trashedAt: Date.now() } }).catch(() => undefined);
      await hedy.request.delete(api(`files/${createdSheetId}`)).catch(() => undefined);
    }
    if (originalAllowP0OutsideHours !== undefined) {
      await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: originalAllowP0OutsideHours }).catch(() => undefined);
    }
    if (originalWorktreeEnabled === false) {
      await call(hedy, "admin.setting.change", { key: "features.worktree.enabled", value: false, expectedVersion: worktreeVersion }).catch(() => undefined);
    }
  }
});
