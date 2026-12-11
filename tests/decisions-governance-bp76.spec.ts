import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workTogetherInNewOrganization } from "./support/accounts";

/*
 * BP76 Chrome E2E — Admin › Apps › Decisions, Admin › Reporting › Decisions,
 * Decision Context Completeness Card & Post-Decision Review Completion (Z.7–Z.11).
 *
 * Runs cleanly with ZERO AI model configured (Part P.3).
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
});
test.afterAll(async () => {
  if (accounts?.[0]) {
    await call(accounts[0], "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: false }).catch(() => {});
  }
  await closeAccounts(accounts ?? []);
});

test("BP76 E2E: Admin Decisions starters & edit, Reporting S.1 suppression, Decision completeness warning & due review completion", async () => {
  const [admin, owner] = accounts;
  const stamp = Date.now();
  await admin.setViewportSize({ width: 1440, height: 900 });
  await owner.setViewportSize({ width: 1440, height: 900 });
  // A department in the shared directory would require a primary department for all later invitations.
  await workTogetherInNewOrganization(admin, owner, `Decision governance ${stamp}`);
  // BP93: Enable `decisions.governance` (default OFF) before testing BP76 Admin Decisions, Reporting & Context Completeness.
  await call(admin, "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
  await admin.reload({ waitUntil: "networkidle" });
  await owner.reload({ waitUntil: "networkidle" });

  const ownerSession = (await (await owner.request.get(api("session"))).json()) as {
    modelsConfigured?: boolean;
    principal: { user: { id: string } };
  };
  const ownerId = ownerSession.principal.user.id;
  expect(ownerSession.modelsConfigured).toBe(false);

  // ---------------------------------------------------------------------------
  // 1. Admin › Apps › Decisions: seed 11 starter decision types & edit one
  // ---------------------------------------------------------------------------
  await visit(admin, "#/admin/p/decisions.apps");
  await expect(admin.getByTestId("admin-decisions-page")).toBeVisible();
  await expect(admin.getByTestId("litigation-discovery-notice")).toContainText("Litigation-discovery relevance");

  await admin.getByTestId("seed-starter-types-btn").click();
  await expect(admin.getByTestId("decision-type-row-customer_discount")).toBeVisible();
  await expect(admin.getByTestId("decision-type-row-purchase")).toBeVisible();
  await expect(admin.getByTestId("decision-type-row-aiops_plan")).toBeVisible();
  const starterRows = admin.locator('[data-testid^="decision-type-row-"]');
  expect(await starterRows.count()).toBeGreaterThanOrEqual(11);

  // Edit `customer_discount` review period to 45 days and save
  await admin.getByTestId("edit-type-customer_discount").click();
  await expect(admin.getByTestId("decision-type-editor")).toBeVisible();
  await admin.getByTestId("type-review-days-input").fill("45");
  await admin.getByTestId("save-decision-type-btn").click();
  await expect(admin.getByTestId("decision-type-row-customer_discount")).toContainText("45 days");

  // ---------------------------------------------------------------------------
  // 2. Admin › Reporting › Decisions: S.1 suppression indicator & zero individual scoring
  // ---------------------------------------------------------------------------
  const smallDept = await call<{ id: string }>(admin, "organization.department.create", {
    name: `BP76 Small Team ${stamp}`,
  });
  await call(admin, "organization.member.departments.set", {
    userId: ownerId,
    primaryDepartmentId: smallDept.id,
  });

  await visit(admin, "#/admin/p/decisions.reporting");
  await expect(admin.getByTestId("admin-decisions-reporting-page")).toBeVisible();
  await expect(admin.getByTestId("decisions-privacy-banner")).toContainText("No individual scoring");

  // Select the small department (< minimum group size) -> suppressed banner appears with zero leaked metrics
  await expect(admin.locator(`[data-testid="report-filter-department"] option[value="${smallDept.id}"]`)).toHaveCount(1);
  await admin.getByTestId("report-filter-department").selectOption(smallDept.id);
  await expect(admin.getByTestId("overall-suppressed-banner")).toBeVisible();
  await expect(admin.getByTestId("overall-suppressed-banner")).toContainText("< minimum group size");
  await expect(admin.getByTestId("decisions-measures-kpis")).toHaveCount(0);

  // ---------------------------------------------------------------------------
  // 3. Decision Detail: Context Completeness card + completing a due Post-Decision Review
  // ---------------------------------------------------------------------------
  const created = await call<{ id: string; options: Array<{ id: string }> }>(owner, "decisions.decision.create", {
    question: `E2E Q4 discount approval ${stamp}`,
    typeId: "customer_discount",
    departmentId: smallDept.id,
    ownerId,
    deciderIds: [ownerId],
    expectedOutcome: "Signed annual contract within 30 days",
    options: [{ title: "85% renewal", summary: "Annual prepayment required" }],
    materials: [
      {
        kind: "outside_record",
        title: "CRM Opportunity #42",
        externalRecord: { label: "CRM Opportunity #42", systemName: "Salesforce", recordId: "OPP-42" },
        sourcePath: "structured",
      },
    ],
    fields: { outsideMeetingWithoutMinutes: true },
  });
  await call(owner, "decisions.decide", {
    decisionId: created.id,
    optionId: created.options[0]!.id,
    rationale: "Approved with full annual prepayment.",
  });
  // Trigger review due immediately for E2E verification
  await call(owner, "decisions.review.triggerDue", {
    decisionId: created.id,
    broughtForwardReason: "30-day review window reached",
  });

  await visit(owner, `#/decisions/${created.id}`);
  await expect(owner.getByTestId("decision-detail")).toBeVisible();

  // Context Completeness Card shows Partial + plain outside-workspace warning!
  const completenessCard = owner.getByTestId("context-completeness-card");
  await expect(completenessCard).toBeVisible();
  await expect(completenessCard.getByTestId("completeness-status-badge")).toHaveText("Partial");
  await expect(completenessCard.getByTestId("completeness-partial-warning")).toContainText(
    "Part of the discussion happened outside the workspace",
  );
  await expect(completenessCard.getByTestId("completeness-gaps-list")).toBeVisible();

  // Post-Decision Review Panel shows Due + Expected vs Actual, owner completes review as Kept!
  const reviewPanel = owner.getByTestId("decision-review-panel");
  await expect(reviewPanel).toBeVisible();
  await expect(reviewPanel.getByTestId("review-status-badge")).toHaveText("Due");
  await expect(reviewPanel.getByTestId("review-expected-summary")).toContainText("Signed annual contract");

  await reviewPanel.getByTestId("review-verdict-select").selectOption("kept");
  await reviewPanel.getByTestId("review-lessons-input").fill("Customer paid in full ahead of schedule; keep 15% floor.");
  await reviewPanel.getByTestId("complete-review-submit").click();

  await expect(reviewPanel.getByTestId("review-status-badge")).toHaveText("Completed");
  await expect(reviewPanel.getByTestId("completed-review-summary")).toContainText("Kept");
  await expect(reviewPanel.getByTestId("completed-review-summary")).toContainText("Customer paid in full");
});
