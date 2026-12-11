import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, sessionUserId, visit } from "./support/accounts";

/*
 * BP74 — Admin › Decision rights matrix CRUD, CSV export/import, "Who decides this?" live tester,
 * and Decisions UI WhoDecidesBadge + pending-review Confirm + without_review Reopen (Z.3, Z.3a, ADR 0086).
 */

const form = (values: Record<string, string>) => ({
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  data: new URLSearchParams(values).toString(),
});
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

let accounts: Page[];
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser);
});
test.afterAll(async () => {
  if (accounts?.[0]) {
    await call(accounts[0], "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: false }).catch(() => {});
  }
  await closeAccounts(accounts ?? []);
});

async function connectOutsideAgent(
  page: Page,
  name: string,
  workspace: string,
): Promise<{ clientId: string; token: string }> {
  const { client_id: client } = (await (
    await page.request.post(api("oauth/register"), {
      data: { client_name: name, grant_types: [DEVICE, "refresh_token"] },
    })
  ).json()) as { client_id: string };
  const device = (await (
    await page.request.post(api("oauth/device"), form({ client_id: client, scope: "read write" }))
  ).json()) as { device_code: string; user_code: string };
  const own = { headers: { origin: PAGE } };
  const asked = (await (
    await page.request.post(api("oauth/request"), { ...own, data: { userCode: device.user_code, workspace } })
  ).json()) as { person: { id: string }; workspace: { id: string } };
  expect(asked.workspace.id).toBe(workspace);
  const approved = await page.request.post(api("oauth/consent"), {
    ...own,
    data: { userCode: device.user_code, approve: true, account: asked.person.id, workspace },
  });
  expect(approved.ok(), await approved.text()).toBe(true);
  const tokens = (await (
    await page.request.post(api("oauth/token"), form({ grant_type: DEVICE, client_id: client, device_code: device.device_code }))
  ).json()) as { access_token: string };
  return { clientId: client, token: tokens.access_token };
}

test("BP74: Admin Decision rights matrix CRUD, CSV export/import, Who decides tester, and Decisions UI Confirm + Reopen", async () => {
  const [hedy] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  // BP93: Enable `decisions.governance` (default OFF) before testing BP74 decision rights matrix & without_review.
  await call(hedy, "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
  const hedyId = await sessionUserId(hedy);
  const ruleType = `expense-exception-${stamp}`;
  const csvRuleType = `travel-policy-${stamp}`;

  // 1. Open Admin › Directory › Decision rights
  await visit(hedy, "#/admin/p/authorization.decisionRights");
  await expect(hedy.getByTestId("admin-decision-rights-page")).toBeVisible();

  // 2. Create rule via Add rule dialog (with_review)
  await hedy.getByTestId("dr-add-rule-btn").click();
  const dialog = hedy.getByTestId("dr-rule-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("dr-input-type").fill(ruleType);
  await dialog.getByTestId("dr-input-name").fill("Expense exception under $500");
  await dialog.getByTestId("dr-input-max-amount").fill("500");
  await dialog.getByTestId("dr-input-currency").fill("USD");
  await dialog.getByTestId("dr-decider-kind-0").selectOption("user");
  await dialog.getByTestId("dr-decider-id-0").selectOption(hedyId);
  await dialog.getByTestId("dr-input-agent-mode").selectOption("with_review");
  await dialog.getByTestId("dr-save-rule-btn").click();

  await expect(hedy.getByTestId("dr-notice")).toContainText("Decision-rights rule saved");
  const matrix = hedy.getByTestId("dr-matrix-table");
  await expect(matrix).toBeVisible();
  await expect(matrix).toContainText(ruleType);
  await expect(matrix).toContainText("With review");

  // 3. Export CSV & Import CSV (dry run validate -> apply)
  await hedy.getByTestId("dr-export-csv-btn").click();
  const exportedOutput = hedy.getByTestId("dr-export-csv-output");
  await expect(exportedOutput).toBeVisible();
  const csvValue = await exportedOutput.inputValue();
  expect(csvValue).toContain("decision_type_id");
  expect(csvValue).toContain(ruleType);

  await hedy.getByTestId("dr-import-csv-btn").click();
  const importPanel = hedy.getByTestId("dr-import-panel");
  await expect(importPanel).toBeVisible();
  const sampleImportCsv = [
    "decision_type_id,name,priority,department_id,include_descendants,amount_min,amount_max,currency,sensitivity_label_ids,reversibilities,field_matchers,deciders,consulted,informed,driver,agent_decision,without_review_max_amount,without_review_daily_cap,without_review_reopen_days",
    `${csvRuleType},Travel policy CSV rule,50,,,0,1000,USD,,,,user:${hedyId},,,,not_allowed,,,`,
  ].join("\n");
  await importPanel.getByTestId("dr-import-csv-textarea").fill(sampleImportCsv);
  await importPanel.getByTestId("dr-import-dryrun-btn").click();
  await expect(importPanel.getByTestId("dr-import-preview-result")).toContainText("1 valid rule(s), 0 error(s)");
  await importPanel.getByTestId("dr-import-apply-btn").click();
  await expect(hedy.getByTestId("dr-notice")).toContainText("Imported CSV: 1 created");
  await expect(matrix).toContainText(csvRuleType);

  // 4. Interactive "Who decides this?" live tester
  const tester = hedy.getByTestId("dr-tester-panel");
  await tester.getByTestId("dr-test-type").fill(ruleType);
  await tester.getByTestId("dr-test-amount").fill("300");
  await tester.getByTestId("dr-test-currency").fill("USD");
  await tester.getByTestId("dr-test-run-btn").click();
  await expect(tester.getByTestId("dr-test-result")).toBeVisible();
  await expect(tester.getByTestId("dr-test-explanation")).toContainText("You may decide this yourself.");
  await expect(tester.getByTestId("dr-test-agent-mode")).toContainText("With review");

  // 5. Decisions UI: WhoDecidesBadge + pending with_review Confirm + without_review Reopen
  const outsideAgent = await connectOutsideAgent(hedy, `BP74Agent-${stamp}`, "default");
  const delegation = await call<{ id: string }>(hedy, "authorization.decisionRights.delegation.grant", {
    agentId: outsideAgent.clientId,
    decisionTypeId: ruleType,
    maxAmount: 500,
    currency: "USD",
    allowWithoutReview: true,
  });

  // 5a. Pending with_review agent decision -> open in Decisions UI -> Confirm in one click!
  const pendingDec = await call<{ id: string; options: { id: string }[] }>(hedy, "decisions.decision.create", {
    question: `Approve airport hotel exception ($300) ${stamp}?`,
    typeId: ruleType,
    state: "ready",
    fields: { amount: 300, currency: "USD" },
    options: [{ title: "Approve $300 reimbursement", summary: "Within $500 policy limit" }],
  });

  const proposeRes = await hedy.request.post(api("capabilities/decisions.agent.decide"), {
    headers: { Authorization: `Bearer ${outsideAgent.token}` },
    data: {
      decisionId: pendingDec.id,
      optionId: pendingDec.options[0].id,
      delegationId: delegation.id,
      rationale: "Flight delayed overnight; $300 is within delegation limit.",
    },
  });
  expect(proposeRes.ok(), await proposeRes.text()).toBe(true);

  await visit(hedy, `#/decisions/${encodeURIComponent(pendingDec.id)}`);
  await expect(hedy.getByTestId("who-decides-badge")).toBeVisible();
  await expect(hedy.getByTestId("who-decides-chip")).toContainText("You may decide this yourself");
  await expect(hedy.getByTestId("agent-pending-review-card")).toBeVisible();
  await hedy.getByTestId("agent-review-confirm-btn").click();
  await expect(hedy.getByTestId("decision-state-badge")).toHaveText("Decided");
  await expect(hedy.getByTestId("agent-reviewed-pill")).toContainText("Decided by an agent (reviewed)");

  // 5b. Switch rule to bounded without_review -> agent auto-decides -> open Decisions UI -> verify pill & Reopen!
  const rulesRes = await call<{ rules: { id: string; decisionTypeId: string; version: number }[] }>(
    hedy,
    "authorization.decisionRights.list",
    { decisionTypeId: ruleType },
  );
  const existingRule = rulesRes.rules[0];
  expect(existingRule).toBeTruthy();

  await call(hedy, "authorization.decisionRights.upsert", {
    id: existingRule.id,
    expectedVersion: existingRule.version,
    decisionTypeId: ruleType,
    name: "Expense exception (bounded without review)",
    condition: { maxAmount: 500, currency: "USD" },
    deciders: [{ kind: "user", id: hedyId }],
    agentDecision: "without_review",
    agentWithoutReviewLimits: { maxAmount: 500, currency: "USD", dailyCap: 5, reopenWindowDays: 14 },
  });

  const autoDec = await call<{ id: string; options: { id: string }[] }>(hedy, "decisions.decision.create", {
    question: `Approve taxi receipt ($120) ${stamp}?`,
    typeId: ruleType,
    state: "ready",
    fields: { amount: 120, currency: "USD" },
    options: [{ title: "Approve $120 taxi", summary: "Airport transfer" }],
  });

  const autoRes = await hedy.request.post(api("capabilities/decisions.agent.decide"), {
    headers: { Authorization: `Bearer ${outsideAgent.token}` },
    data: {
      decisionId: autoDec.id,
      optionId: autoDec.options[0].id,
      delegationId: delegation.id,
      rationale: "Routine ground transfer under $500 bound.",
    },
  });
  expect(autoRes.ok(), await autoRes.text()).toBe(true);

  // An urgent notification must leave Reopen reachable even outside working hours.
  const { allowP0OutsideHours } = await call<{ allowP0OutsideHours: boolean }>(hedy, "notifications.attention.preferences.get");
  let ids: string[] = [];
  try {
    await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
    const notice = await call<{ ids: string[] }>(hedy, "notifications.attention.create", {
      kind: "admin.incident.open", title: "Delivery incident", level: "P0", levelReason: "Delivery is blocked", decision: false,
    });
    ids = notice.ids;
    await visit(hedy, `#/decisions/${encodeURIComponent(autoDec.id)}`);
    await expect(hedy.getByTestId("decision-state-badge")).toHaveText("Decided");
    await expect(hedy.getByTestId("agent-without-review-pill")).toContainText("Decided by an agent without review");
    await expect(hedy.getByTestId("who-decides-section").getByTestId("attention-card")).toBeVisible();
    await hedy.getByTestId("agent-reopen-btn").click();
    await expect(hedy.getByTestId("decision-state-badge")).toHaveText("Ready");
    await expect(hedy.getByTestId("decision-detail")).toContainText("Reopened 1×");
  } finally {
    if (ids.length) await call(hedy, "notifications.notification.remove", { ids });
    await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours });
  }
});
