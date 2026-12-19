import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP82 RD.5 Chrome E2E — End-to-End 6-Stage Decision Trace Demonstration (`RDY-BP-005`, `RDY-BP-AT-03` / AC 20).
 *
 * Walks the complete decision lifecycle in real Chrome against a fresh production build with zero
 * external accounts (supports both SQLite default and `WORKSPACE_TEST_DATABASE_URL` PostgreSQL):
 *   1. Notice & Prepare: Seed prior standing & one-off discount precedents; create
 *      an existing Acme renewal record and add options in Projects.
 *   2. Discuss & Decide: Attach evidence, set decision deadline, and record choice
 *      "85% (15% discount, annual prepay)" with explicit rationale in the UI.
 *   3. Carry Out: Record confirmed business outcome (`completed_in_business_terms`) and verify
 *      the unified execution/outcome status in the Decisions UI.
 *   4. Review: Schedule and complete post-decision review recording "renewal won", verifying
 *      the Review panel in the UI.
 *   5. Learn & Reuse:
 *      - Export the decision trace as OCEL 2.0 JSON in Admin › Reporting › Processes UI;
 *      - Open Precedents (`#/projects/precedents`) and verify the decided Acme Q4 renewal
 *        now surfaces as a searchable precedent for the next discount request!
 */

test("BP82 RD.5: Full 6-stage decision trace demo in Chrome (precedents, evidence, decide, confirmed outcome, review, OCEL 2.0 export, precedent reuse)", async ({ page, request }) => {
  test.setTimeout(150_000);
  await startEmpty({ request });
  await page.setViewportSize({ width: 1440, height: 900 });

  const api = async <T = Record<string, unknown>>(id: string, input: object): Promise<T> => {
    const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(res.status(), `${id} failed: ${await res.text()}`).toBe(200);
    return (await res.json()) as T;
  };

  const session = (await (await request.get(`${SERVER}/workspace-api/session`)).json()) as {
    principal?: { user: { id: string }; workspace: { id: string } };
  };
  const userId = session.principal?.user.id ?? "local-user";
  const workspaceId = session.principal?.workspace.id ?? "default";

  // Seed one prior standing precedent & one prior one-off precedent for comparison
  const priorOneOff = await api<{ id: string; options: Array<{ id: string }> }>("projects.decision.create", {
    question: "Customer discount — Contoso Q3 renewal exception",
    typeId: "pricing-exception",
    ownerId: userId,
    deciderIds: [userId],
    scope: "this_case_only",
    options: [{ title: "85% (15% one-off discount, annual prepay)", summary: "Single-order exception" }],
  });
  await api("projects.decide", {
    decisionId: priorOneOff.id,
    optionId: priorOneOff.options[0]!.id,
    optionVersion: 1,
    rationale: "One-off 15% discount approved for Contoso Q3 only.",
    scope: "this_case_only",
  });

  // -------------------------------------------------------------------------
  // Stage 1 & 2 (Notice & Prepare): Open an existing renewal from Projects
  // -------------------------------------------------------------------------
  await api("admin.featureSuites.set", { suiteId: "projects.governance", enabled: true });
  const renewal = await api<{ id: string }>("projects.decision.create", {
    question: "Customer discount — Acme Q4 renewal",
  });
  await page.goto("/#/projects");
  await page.getByRole("link", { name: "Approval and outcome records", exact: true }).click();
  await expect(page.getByRole("heading", { name: "All records" })).toBeVisible({ timeout: 30_000 });

  await expect(page.getByRole("button", { name: "New decision" })).toHaveCount(0);
  await page.getByTestId(`decision-card-${renewal.id}`).getByRole("link").click();

  await expect(page.getByTestId("decision-detail")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Customer discount — Acme Q4 renewal", level: 1 })).toBeVisible();

  // Extract decision ID from the hash URL (`#/projects/<id>`)
  const acmeId = decodeURIComponent(new URL(page.url()).hash.split("/")[2] ?? "");
  expect(acmeId.length).toBeGreaterThan(0);

  // Add option via UI
  await page.getByTestId("decision-add-option-toggle").click();
  await page.getByTestId("decision-option-title").fill("85% (15% discount, annual prepay)");
  await page.getByTestId("decision-option-summary").fill("One-off 15% discount conditional on upfront annual payment");
  await page.getByTestId("decision-option-save").click();
  await expect(page.getByTestId("decision-detail")).toContainText("85% (15% discount, annual prepay)");

  // -------------------------------------------------------------------------
  // Stage 3 (Discuss & Decide): Attach anchored evidence, set deadline, and decide with rationale
  // -------------------------------------------------------------------------
  const acmeRecord = await api<{ id: string; options: Array<{ id: string }> }>("projects.decision.get", { id: acmeId });
  const optId = acmeRecord.options[0]!.id;

  await api("projects.evidence.add", {
    decisionId: acmeId,
    optionId: optId,
    optionVersion: 1,
    kind: "fact",
    quote: { exact: "Acme confirmed annual prepayment wire within 10 business days at 85% tier." },
    anchor: {
      resource: { workspace: workspaceId, type: "projects.decision", id: acmeId },
      anchor: { kind: "decision", decisionId: acmeId },
    },
  });
  await api("projects.time.set", {
    decisionId: acmeId,
    deadlineAt: "2026-12-15T17:00:00.000Z",
  });

  await page.reload();
  await expect(page.getByTestId("decision-evidence-panel")).toContainText("Acme confirmed annual prepayment wire");

  // Decide in the UI with explicit rationale
  await page.getByTestId("decision-decide-rationale").fill("Approved 85% (15% discount, annual prepay) for Acme Q4 renewal with margin floor intact.");
  await page.getByTestId("decision-decide-submit").click();
  await expect(page.getByTestId("decision-state-badge")).toHaveText("Decided", { timeout: 15_000 });
  await expect(page.getByTestId("decision-outcome-box")).toContainText("85% (15% discount, annual prepay)");

  // -------------------------------------------------------------------------
  // Stage 4 & 5 (Carry Out & Review): Record confirmed business outcome & post-decision review "renewal won"
  // -------------------------------------------------------------------------
  await api("projects.outcome.recordStep", {
    decisionId: acmeId,
    stepKey: "paid",
    label: "CRM discount applied and Acme Q4 annual prepayment received.",
    gradedOutcome: "completed_in_business_terms",
    validFrom: new Date().toISOString(),
  });
  const review = await api<{ id: string }>("projects.review.schedule", {
    decisionId: acmeId,
    dueAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  });
  await api("projects.review.complete", {
    reviewId: review.id,
    verdict: "kept",
    lessonsLearned: "renewal won — annual prepayment cleared on schedule.",
  });

  // Records created under governance stay readable in the ordinary history view.
  await api("admin.featureSuites.set", { suiteId: "projects.governance", enabled: false });
  await page.reload();
  await expect(page.getByTestId("outcome-status-compact")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("decision-review-panel")).toContainText("renewal won");

  // -------------------------------------------------------------------------
  // Stage 6a (Learn): Export OCEL 2.0 in Admin › Reporting › Processes UI
  // -------------------------------------------------------------------------
  const stubConn = await api<{ id: string }>("models.connection.create", {
    preset: "self-hosted",
    name: "BP82 Demo Process Standards Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  });

  try {
    await api("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
    await page.goto("/#/admin/p/models.processes");
    const exportSection = page.getByTestId("process-standards-export-section");
    await expect(exportSection).toBeVisible({ timeout: 20_000 });
    await exportSection.getByTestId("process-standards-export-format").selectOption("ocel2_json");
    await exportSection.getByTestId("process-standards-export-btn").click();
    const exportResult = exportSection.getByTestId("process-standards-export-result");
    await expect(exportResult).toBeVisible({ timeout: 15_000 });
    await expect(exportResult).toContainText("ocel2.json");
    // The decisions are counted in the result's own line. The page shows only the file's first 1200 characters below it,
    // and which object types those hold depends on what the cases before this one left in the workspace: looking for
    // "Decision" there held only while this file ran second in its shard.
    await expect(exportResult).toContainText(/[1-9]\d* decisions?\b/);
    await expect(exportResult).toContainText("evidence items");

    // -------------------------------------------------------------------------
    // Stage 6b (Reuse): Verify decided Acme Q4 renewal surfaces as a precedent in Precedents UI
    // -------------------------------------------------------------------------
    await page.goto("/#/projects/records");
    await page.getByTestId("decisions-precedents-tab").click();
    await expect(page.getByTestId("precedent-search-panel")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("precedent-search-query").fill("Acme Q4 renewal");
    await page.getByTestId("precedent-search-submit").click();
    await expect(page.getByTestId(`precedent-card-${acmeId}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`precedent-card-${acmeId}`)).toContainText("Customer discount — Acme Q4 renewal");
  } finally {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "projects.governance", enabled: false } }).catch(() => undefined);
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
    await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConn.id } }).catch(() => undefined);
  }
});

test("Project dialogs contain focus and restore it after Escape", async ({ page, request }) => {
  await startEmpty({ request });
  await page.goto("/#/projects");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("New project");
  await dialog.getByLabel("Project name", { exact: true }).fill("Plan the workshop");
  const created = page.waitForResponse(response => response.url().endsWith("/capabilities/projects.project.create") && response.request().method() === "POST");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  const response = await created;
  expect(response.ok()).toBeTruthy();
  const { id: projectId, primaryDecisionId, decisionIds } = await response.json();
  try {
    await expect(dialog).toBeHidden();
    expect(primaryDecisionId).toBeUndefined();
    expect(decisionIds).toEqual([]);
    await expect(page.getByTestId("goal-dashboard-title")).toHaveText("Plan the workshop");

    await page.setViewportSize({ width: 320, height: 700 });
    for (const id of ["goal-share-btn", "goal-open-report-modal-btn", "goal-start-approval-btn"]) {
      if (id === "goal-start-approval-btn") {
        await page.getByRole("navigation", { name: "Plan the workshop" }).getByRole("button", { name: "Approvals" }).click();
      }
      const trigger = page.getByTestId(id);
      await trigger.click();
      await expect(dialog.locator(":focus")).toHaveCount(1);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      if (id === "goal-share-btn") {
        await page.getByTestId("goal-share-role-select").click();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  } finally {
    // Active goals survive the file reset and add a switcher to every subsequent page header.
    const archived = await request.post(`${SERVER}/workspace-api/capabilities/projects.project.archive`, { data: { projectId } });
    expect(archived.ok()).toBeTruthy();
  }
});
