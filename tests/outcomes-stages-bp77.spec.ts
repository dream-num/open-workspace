import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP77 — Separated Stage Times & Failure Classes (Y.2), Graded Outcomes & Isolated Unknown (Y.3),
 * and Bitemporal Decision Outcome Ladder (Z.17 E.6; DEC-AT-101, DEC-AT-107, XSY-BP-AT-01, XSY-BP-AT-02).
 *
 * Exercises the GM3 UI in Chrome with ZERO model configured (Part P.3):
 * - Decision detail renders the GM3 Outcome Ladder stepper (Approved -> Quote sent -> Accepted by customer ->
 *   Contract signed -> Paid) and lets a person advance steps manually with valid times and external record badges.
 * - Recording an `unknown` step shows a separated `Unknown` pill without distorting confirmed completion rate.
 * - Withdrawing `"Accepted by customer"` marks it `"Withdrawn"` and displays the withdrawal in the review callout.
 * - Bitemporal `"As known at"` time-travel inspector steps back to signing time and shows `"Accepted by customer"`
 *   STILL as `"Reached"` / `"Accepted"` while preserving all live snapshot chips and returning to `"Withdrawn"` on Live view.
 * - Read-only `informed` viewer (`grace`) sees the Outcome Ladder with mutating controls hidden (`canEdit: false`).
 * - Separated 6-class stage-time stacked breakdown bar (`Model`, `Outside call`, `Waiting: person`,
 *   `Waiting: approval`, `Waiting: system`, `Queued`), clean LLMOps AI error rate (excluding non-AI failures),
 *   and separated `Unknown` graded-outcome pill render in BOTH Decision detail and `Admin › Apps › Flows`.
 */

let accounts: Page[];
const minimumGroupSize = "organization.privacy.minimumGroupSize";
let restoreGroupSize: { value?: number; expectedVersion: number } | undefined;
test.beforeAll(async ({ browser }) => {
  test.setTimeout(60_000);
  // 4 OIDC members (hedy + ada + grace + katherine); the test adds a 5th own-account member via invite link
  // so the org has >= 5 active members for Part S.1 minimumGroupSize (5).
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
});
test.afterAll(async () => {
  if (restoreGroupSize) await call(accounts[0], "admin.setting.change", { key: minimumGroupSize, ...restoreGroupSize });
});
test.afterAll(async () => {
  if (accounts?.[0]) {
    await call(accounts[0], "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: false }).catch(() => {});
  }
  await closeAccounts(accounts ?? []);
});

test("BP77: Bitemporal Outcome Ladder progression, withdrawal & As-known-at time travel, read-only viewer guard, plus separated 6-class Stage Times & isolated Unknown pill (model-free)", async ({ browser }) => {
  const [hedy, ada, grace, katherine] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  await ada.setViewportSize({ width: 1440, height: 900 });
  await grace.setViewportSize({ width: 1440, height: 900 });
  await workIn(hedy, "default");
  await workIn(ada, "default");
  await workIn(grace, "default");
  await workIn(katherine, "default");
  // BP93: Enable `decisions.governance` (default OFF) before testing full Outcome Ladder editor & As-known-at time travel UI.
  await call(hedy, "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
  await ada.reload({ waitUntil: "networkidle" });
  await grace.reload({ waitUntil: "networkidle" });

  // Ensure the organization has >= 5 active members so org-wide Admin › Apps › Flows passes Part S.1 (min 5).
  const deptList = await call<{ departments?: Array<{ id: string }> } | Array<{ id: string }>>(hedy, "organization.department.list", {});
  const existingDepts = Array.isArray(deptList) ? deptList : (deptList.departments ?? []);
  const invited = await call<{ link: string }>(hedy, "organization.invitation.create", {
    email: `bp77.m5.${stamp}@example.com`,
    role: "member",
    link: true,
    ...(existingDepts[0] ? { primaryDepartmentId: existingDepts[0].id } : {}),
  });
  const joinToken = invited.link.split("#/join/")[1];
  expect(joinToken).toBeTruthy();
  const member5Ctx = await browser.newContext();
  try {
    const createRes = await member5Ctx.request.post(api("account/create"), {
      headers: { origin: PAGE },
      data: {
        token: joinToken,
        name: "Member Five",
        password: `${randomBytes(12).toString("base64url")} copper kettle`,
      },
    });
    expect(createRes.ok(), await createRes.text()).toBe(true);
  } finally {
    await member5Ctx.close();
  }

  // Set S.1 minimumGroupSize to 5 (default is 10) so our 5-member org displays org-wide Flows stage metrics cleanly.
  const privSettings = await call<{ key: string; own?: { value?: number; version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  const previous = privSettings.find((entry) => entry.key === minimumGroupSize)?.own;
  const changed = await call<{ own: { version: number } }>(hedy, "admin.setting.change", {
    key: minimumGroupSize,
    value: 5,
    expectedVersion: previous?.version ?? 0,
  });
  restoreGroupSize = { value: previous?.value, expectedVersion: changed.own.version };

  const session = (await (await ada.request.get(api("session"))).json()) as {
    modelsConfigured?: boolean;
  };
  const graceSession = (await (await grace.request.get(api("session"))).json()) as {
    principal: { user: { id: string } };
  };
  const graceId = graceSession.principal.user.id;
  expect(session.modelsConfigured).toBe(false);

  // 1. Create a customer-discount decision with Grace as read-only informed viewer, and open detail view as Ada
  const decision = await call<{ id: string }>(ada, "decisions.decision.create", {
    question: `Approve 15% renewal discount for Apex Bio ${stamp}?`,
    typeId: "customer-discount",
    informedIds: [graceId],
  });
  await visit(ada, `#/decisions/${encodeURIComponent(decision.id)}`);

  const ladderPanel = ada.getByTestId("outcome-ladder-panel");
  await expect(ladderPanel).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-approved")).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-quote_sent")).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-accepted_by_customer")).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-contract_signed")).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-paid")).toBeVisible();

  // 2. Advance steps manually through the GM3 UI (zero model required)
  const recordStepViaUi = async (opts: {
    stepKey: string;
    graded: string;
    system?: string;
    label?: string;
    validFrom: string;
    reason?: string;
  }) => {
    await ladderPanel.getByTestId("outcome-record-toggle").click();
    const form = ladderPanel.getByTestId("outcome-record-form");
    await expect(form).toBeVisible();
    await form.getByTestId("outcome-record-step-select").selectOption(opts.stepKey);
    await form.getByTestId("outcome-record-graded-select").selectOption(opts.graded);
    if (opts.system) await form.getByTestId("outcome-record-system").fill(opts.system);
    if (opts.label) await form.getByTestId("outcome-record-external-label").fill(opts.label);
    await form.getByTestId("outcome-record-valid-from").fill(opts.validFrom);
    if (opts.reason) await form.getByTestId("outcome-record-reason").fill(opts.reason);
    await form.getByTestId("outcome-record-submit").click();
    await expect(form).toBeHidden();
  };

  await recordStepViaUi({
    stepKey: "approved",
    graded: "stored",
    system: "Approvals",
    label: "Approval #A-1",
    validFrom: "2026-11-01T09:00:00.000Z",
  });
  await expect(ladderPanel.getByTestId("outcome-step-approved")).toHaveAttribute("data-status", "reached");

  await recordStepViaUi({
    stepKey: "quote_sent",
    graded: "sent",
    system: "Acme CRM",
    label: "Quote #Q-101",
    validFrom: "2026-11-02T10:00:00.000Z",
  });
  await expect(ladderPanel.getByTestId("outcome-step-quote_sent")).toHaveAttribute("data-status", "reached");

  await recordStepViaUi({
    stepKey: "accepted_by_customer",
    graded: "accepted",
    system: "Acme CRM",
    label: "Quote #Q-101 Accepted",
    validFrom: "2026-11-03T14:00:00.000Z",
    reason: "Customer accepted discount quote",
  });
  await expect(ladderPanel.getByTestId("outcome-step-accepted_by_customer")).toHaveAttribute("data-status", "reached");
  await expect(ladderPanel.getByTestId("outcome-step-graded-accepted_by_customer")).toHaveText("Accepted");

  await recordStepViaUi({
    stepKey: "contract_signed",
    graded: "stored",
    system: "DocSign",
    label: "Contract #C-101",
    validFrom: "2026-11-03T14:30:00.000Z",
  });
  await expect(ladderPanel.getByTestId("outcome-step-contract_signed")).toHaveAttribute("data-status", "reached");

  // Record `paid` as `unknown` (no system name -> shows localized actorKind badge "Person")
  await recordStepViaUi({
    stepKey: "paid",
    graded: "unknown",
    validFrom: "2026-11-04T09:00:00.000Z",
    reason: "Settlement webhook not received yet",
  });
  await expect(ladderPanel.getByTestId("outcome-step-paid")).toHaveAttribute("data-status", "unknown");
  await expect(ladderPanel.getByTestId("outcome-step-paid")).toContainText("Person");
  await expect(ladderPanel.getByTestId("outcome-ladder-unknown-pill")).toContainText("Unknown: 1");
  await expect(ladderPanel.getByTestId("outcome-ladder-summary")).toContainText("100% confirmed completion");

  // Fetch exact recordedAt on signing day so we can time-travel back after withdrawal
  const preWithdrawalLadder = await call<{
    steps: { stepKey: string; recordedAt?: string }[];
  }>(ada, "decisions.outcome.list", { decisionId: decision.id });
  const signingKnownAt = preWithdrawalLadder.steps.find((s) => s.stepKey === "contract_signed")?.recordedAt;
  expect(signingKnownAt).toBeTruthy();

  // 3. Withdraw "Accepted by customer" 7 days later via UI
  await ladderPanel.getByTestId("outcome-withdraw-btn-accepted_by_customer").click();
  const withdrawForm = ladderPanel.getByTestId("outcome-withdraw-form-accepted_by_customer");
  await expect(withdrawForm).toBeVisible();
  await withdrawForm.getByTestId("outcome-withdraw-reason").fill("Customer cancelled discount acceptance");
  await withdrawForm.getByTestId("outcome-withdraw-valid-from").fill("2026-11-10T16:30:00.000Z");
  await withdrawForm.getByTestId("outcome-withdraw-submit").click();
  await expect(withdrawForm).toBeHidden();

  // Live view shows Withdrawn badge & review withdrawals callout
  await expect(ladderPanel.getByTestId("outcome-step-accepted_by_customer")).toHaveAttribute("data-status", "withdrawn");
  await expect(ladderPanel.getByTestId("outcome-step-status-accepted_by_customer")).toHaveText("Withdrawn");
  const withdrawalsBox = ladderPanel.getByTestId("outcome-ladder-withdrawals");
  await expect(withdrawalsBox).toBeVisible();
  await expect(withdrawalsBox).toContainText("Accepted by customer");
  await expect(withdrawalsBox).toContainText("Customer cancelled discount acceptance");

  const liveChipCount = await ladderPanel.locator('[data-testid^="outcome-snapshot-chip-"]').count();
  expect(liveChipCount).toBeGreaterThanOrEqual(5);

  // 4. Bitemporal "As known at" inspector: jump back to signing day -> STILL shows Reached / Accepted
  //    AND keeps all live snapshot chips stable (Finding #13)!
  await ladderPanel.getByTestId("outcome-known-at-input").fill(signingKnownAt!);
  await ladderPanel.getByTestId("outcome-as-of-input").fill("2026-11-03T15:00:00.000Z");
  await ladderPanel.getByTestId("outcome-known-at-apply").click();

  await expect(ladderPanel.getByTestId("outcome-historical-banner")).toBeVisible();
  await expect(ladderPanel.getByTestId("outcome-step-accepted_by_customer")).toHaveAttribute("data-status", "reached");
  await expect(ladderPanel.getByTestId("outcome-step-graded-accepted_by_customer")).toHaveText("Accepted");
  await expect(ladderPanel.locator('[data-testid^="outcome-snapshot-chip-"]')).toHaveCount(liveChipCount);

  // Return to Live view -> shows Withdrawn again!
  await ladderPanel.getByTestId("outcome-known-at-reset").click();
  await expect(ladderPanel.getByTestId("outcome-historical-banner")).toBeHidden();
  await expect(ladderPanel.getByTestId("outcome-step-accepted_by_customer")).toHaveAttribute("data-status", "withdrawn");

  // 4b. Read-only `informed` viewer (Grace) sees the Outcome Ladder WITHOUT Record/Withdraw buttons (Finding #15)
  await visit(grace, `#/decisions/${encodeURIComponent(decision.id)}`);
  const graceLadder = grace.getByTestId("outcome-ladder-panel");
  await expect(graceLadder).toBeVisible();
  await expect(graceLadder.getByTestId("outcome-step-accepted_by_customer")).toHaveAttribute("data-status", "withdrawn");
  await expect(graceLadder.getByTestId("outcome-record-toggle")).toHaveCount(0);
  await expect(graceLadder.locator('[data-testid^="outcome-withdraw-btn-"]')).toHaveCount(0);

  // 5. Seed separated 6-class stage timings + graded outcomes with isolated `unknown`
  const corrId = `corr-e2e-${stamp}`;
  const stages = [
    { stepKey: "s-model-ok", stageTimeClass: "model_processing", durationMs: 1200 },
    { stepKey: "s-model-bad", stageTimeClass: "model_processing", failureClass: "model_output_invalid", durationMs: 600 },
    { stepKey: "s-outside", stageTimeClass: "outside_call", failureClass: "outside_error", durationMs: 2500 },
    { stepKey: "s-person", stageTimeClass: "waiting_for_person", failureClass: "declined_by_person", durationMs: 14_000 },
    { stepKey: "s-approval", stageTimeClass: "waiting_for_approval", durationMs: 28_000 },
    { stepKey: "s-extwait", stageTimeClass: "waiting_for_outside_system", durationMs: 6000 },
    { stepKey: "s-queue", stageTimeClass: "queued", durationMs: 1500 },
  ];
  for (const st of stages) {
    await call(ada, "automation.stages.record", {
      correlationId: corrId,
      decisionId: decision.id,
      ...st,
    });
  }
  await call(ada, "automation.outcomes.record", {
    correlationId: corrId,
    decisionId: decision.id,
    connectionId: "erp-e2e",
    operationId: "quotes.send",
    confirmationMethod: "erp_business_event",
    gradedOutcome: "completed_in_business_terms",
  });
  await call(ada, "automation.outcomes.record", {
    correlationId: corrId,
    decisionId: decision.id,
    connectionId: "erp-e2e",
    operationId: "invoices.settle",
    confirmationMethod: "webhook_receipt",
    gradedOutcome: "unknown",
  });

  // Reload decision detail and verify separated 6-class stage bar, clean LLMOps 50% rate, and isolated Unknown pill
  await ada.reload();
  const decStageBox = ada.getByTestId("decision-stage-breakdown");
  await expect(decStageBox).toBeVisible();
  await expect(decStageBox.getByTestId("decision-stage-stacked-bar")).toBeVisible();
  for (const cls of [
    "model_processing",
    "outside_call",
    "waiting_for_person",
    "waiting_for_approval",
    "waiting_for_outside_system",
    "queued",
  ]) {
    await expect(decStageBox.locator(`[data-stage-class="${cls}"]`)).toBeVisible();
  }
  await expect(decStageBox.getByTestId("decision-llmops-error-rate")).toContainText("50% (1)");
  await expect(decStageBox.getByTestId("decision-outcome-unknown-pill")).toContainText("Unknown: 1");

  // 6. Visit Admin › Apps › Flows (`#/admin/p/automation.flows`) as deployment admin (`hedy`) and verify
  //    the organization-wide separated Stage Times stacked bar & separated Unknown pill work with ZERO model!
  await visit(hedy, "#/admin/p/automation.flows");
  const flowsPanel = hedy.getByTestId("flows-stage-outcomes-panel");
  await expect(flowsPanel).toBeVisible();
  await expect(flowsPanel.getByTestId("flows-stage-stacked-bar")).toBeVisible();
  for (const cls of [
    "model_processing",
    "outside_call",
    "waiting_for_person",
    "waiting_for_approval",
    "waiting_for_outside_system",
    "queued",
  ]) {
    await expect(flowsPanel.locator(`[data-stage-class="${cls}"]`)).toBeVisible();
  }
  await expect(flowsPanel.getByTestId("flows-llmops-error-rate")).toBeVisible();
  await expect(flowsPanel.getByTestId("flows-aiops-outside-errors")).toBeVisible();
  await expect(flowsPanel.getByTestId("flows-outcomes-unknown-pill")).toContainText("Unknown:");
});
