import { expect, test } from "@playwright/test";
import { closeAccounts, call as accountsCall, prepareAccounts, visit, workTogetherInNewOrganization } from "./support/accounts";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP59: Part M (Process Operations / LLMOps) + Part L (Learning Loop & Specialist Models) + Part R.4 UI.
 *
 * Verifies in real Chrome:
 * 1. Admin › Apps › AI models › Learning: Part S.1 suppression ("Fewer than 10 people"), Part L.6 regional duty
 *    confirmation checkbox gate (EU works council + Japan APPI), L.4 specialist readiness cards, fast-loop proposals
 *    scan, and recent releases navigation.
 * 2. Admin › Apps › AI models › Releases: propose AI configuration release, preview sandbox replay budget (zero real
 *    side effects), execute sandbox replay, and register an Apache-2.0 trained specialist model asset (L.7).
 * 3. Account Menu › "What of my work was used for learning" (`#/my-learning`): personal capture switches, self-service
 *    opt-out save, own summary, and personal pattern scan.
 * 4. Admin › Reporting › Processes (with >= 10 members via prepareAccounts): full 6 M.2 outcome measures, visual SVG
 *    Process Map highlighting the slowest bottleneck step (`data-slowest="true"`) and AI task step (`data-has-ai="true"`),
 *    plus strict Part S.1 suppression ("Fewer than 10 people") when filtering by a small department!
 */

test("Admin manages Learning Loop dashboard, AI Releases sandbox replay, trained assets, and employee opens personal learning page", async ({ page, request }) => {
  await startEmpty({ request });
  const api = async (id: string, input: object) => {
    const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(res.status(), `${id} failed: ${await res.text()}`).toBe(200);
    return res.json();
  };

  // Seed a stub configured model connection so model-dependent Learning & Releases tabs are visible (BP70 / Part P.3).
  const stubConn = await api("models.connection.create", {
    preset: "self-hosted",
    name: "ProcessOps E2E Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  }) as { id: string };

  try {
  // BP93: Enable `ai.operations` (default OFF) before exercising Learning, Releases & My Learning UI.
  await api("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
  // Reset personal opt-out and org learning policy so assertions start cleanly.
  await api("models.learning.optout.set", { structureOptOut: false, contentOptOut: false });
  await api("models.learning.policy.set", {
    scopeType: "organization",
    app: "*",
    structureCapture: true,
    contentCapture: false,
  });

  await page.setViewportSize({ width: 1440, height: 900 });

  // 1. Admin › Apps › AI models › Learning (R.4 + L.4 + L.6 + S.1)
  await page.goto("/#/admin/p/models.ai/learning");
  const learningRoot = page.getByRole("region", { name: "Learning data" });
  await expect(learningRoot).toBeVisible();

  // Single-user local workspace (< 10 members): overview shows Part S.1 "Fewer than 10 people" suppression!
  const overviewCard = learningRoot.getByRole("region", { name: "Learning loop overview" });
  await expect(overviewCard).toContainText(/Fewer than 10 people/i);

  // L.6 Regional legal duties confirmation gate: ticking content capture disables Save until EU/APPI box is checked!
  const policyCard = learningRoot.getByRole("region", { name: "Capture policies" });
  await policyCard.getByLabel("Opt in to content capture for this scope and app (respects employee opt-out)").check();
  const savePolicyBtn = policyCard.getByRole("button", { name: "Save capture policy" });
  await expect(savePolicyBtn).toBeDisabled();
  await policyCard.getByLabel("Confirm EU employee-representative consultation and Japan APPI employee notice duties").check();
  await expect(savePolicyBtn).toBeEnabled();
  await savePolicyBtn.click();
  await expect(learningRoot.getByRole("status")).toContainText("Capture policy saved.");
  await expect(policyCard).toContainText("EU/APPI");

  // L.4 Specialist training readiness cards render with "Keep using fast loop" advice for low-volume orgs
  const readinessCard = learningRoot.getByRole("region", { name: "Specialist training readiness by task" });
  await expect(readinessCard).toBeVisible();
  await expect(readinessCard).toContainText("Keep using fast loop");

  // L.2 Fast-loop org proposal scan button works cleanly
  const proposalsCard = learningRoot.getByRole("region", { name: "Fast-loop skill and flow proposals" });
  await proposalsCard.getByRole("button", { name: "Scan for proposals" }).click();
  await expect(learningRoot.getByRole("status")).toContainText(/Scanned confirmed work/i);

  // 2. Navigate via "Open Releases" to Admin › Apps › AI models › Releases (M.3/M.4/M.5/L.7)
  await learningRoot.getByRole("link", { name: "Open Releases" }).click();
  const releasesRoot = page.getByRole("region", { name: "Releases", exact: true });
  await expect(releasesRoot).toBeVisible();

  // Propose a new AI configuration release
  const proposeForm = releasesRoot.getByRole("region", { name: "Propose new release" });
  const releaseTitle = `Expense Prompt Release ${Date.now()}`;
  await proposeForm.getByLabel("Release name").fill(releaseTitle);
  await proposeForm.getByLabel("Description").fill("Verify sandbox replay gate in E2E");
  await proposeForm.getByRole("button", { name: "Propose release" }).click();
  await expect(releasesRoot.getByRole("status")).toContainText(/Proposed release v/i);

  const releaseRow = releasesRoot.locator("tbody tr", { hasText: releaseTitle }).first();
  await expect(releaseRow).toBeVisible();

  // Preview replay budget before starting (M.4)
  await releaseRow.getByRole("button", { name: "Preview replay budget" }).click();
  await expect(releasesRoot.getByRole("status")).toContainText(/Estimated replay budget:.*Zero real side effects/i);

  // Run isolated sandbox replay -> passes with stubbed side effects and 0 executed!
  await releaseRow.getByRole("button", { name: "Run sandbox replay" }).click();
  await expect(releasesRoot.getByRole("status")).toContainText(/Sandbox replay passed.*0 executed/i);
  await expect(releaseRow).toContainText("replay_passed");

  // L.7 Register, evaluate, and promote an Apache-2.0 trained specialist model asset (Finding #11)
  const assetsCard = releasesRoot.getByRole("region", { name: "Trained specialist model assets" });
  const assetTitle = `Northstar Expense LoRA ${Date.now()}`;
  await assetsCard.getByLabel("Asset name").fill(assetTitle);
  await assetsCard.getByLabel("Base model").fill("Qwen2.5-7B-Instruct");
  await assetsCard.getByLabel("Base license (e.g. Apache-2.0, MIT)").fill("Apache-2.0");
  await assetsCard.getByLabel("Sensitivity label ID").fill("confidential");
  await assetsCard.getByLabel("Encrypted storage reference").fill("kms://vault/northstar/expense-lora.enc");
  await assetsCard.getByRole("button", { name: "Register trained asset" }).click();
  await expect(releasesRoot.getByRole("status")).toContainText("Trained specialist model asset registered.");
  const assetRow = assetsCard.locator("tbody tr", { hasText: assetTitle }).first();
  await expect(assetRow).toBeVisible();
  await assetRow.getByRole("button", { name: "Mark evaluated" }).click();
  await expect(assetRow).toContainText("evaluated");
  await expect(assetRow.getByRole("button", { name: "Promote" })).toBeVisible();

  // M.5 small-org process measures note is displayed on Rollouts card (Finding #12)
  await expect(releasesRoot.getByRole("region", { name: "Department rollout & A/B experiment" })).toContainText(/small organizations/i);

  // 3. Personal view: Account Menu -> "What of my work was used for learning" (`#/my-learning`, L.6)
  await page.goto("/#/my-learning");
  const minePage = page.getByRole("main", { name: "What of my work was used for learning" });
  await expect(minePage).toBeVisible();
  const switchesCard = minePage.getByRole("region", { name: "Capture switches that apply to you" });
  await expect(switchesCard).toBeVisible();
  await expect(switchesCard.locator('[data-applicable-policies="true"]')).toBeVisible();
  await expect(switchesCard.locator('[data-content-apps="true"]')).toContainText("*");
  await expect(minePage.getByRole("region", { name: "Erase my learning data" })).toBeVisible();
  await expect(minePage.getByRole("region", { name: "Your own capture summary" })).toBeVisible();

  // Save personal opt-out choice & reset
  const optOutCard = minePage.getByRole("region", { name: "Your privacy opt-out choices" });
  await optOutCard.getByLabel("Opt out of content capture").check();
  await optOutCard.getByRole("button", { name: "Save preferences" }).click();
  await expect(minePage.getByRole("status")).toContainText("Your learning privacy preferences were saved.");

  await optOutCard.getByLabel("Opt out of content capture").uncheck();
  await optOutCard.getByRole("button", { name: "Save preferences" }).click();
  await expect(minePage.getByRole("status")).toContainText("Your learning privacy preferences were saved.");

  // Scan personal repeated patterns
  await minePage.getByRole("button", { name: "Check for repeated patterns" }).click();
  await expect(minePage.getByRole("status")).toContainText(/Scanned confirmed work/i);

  // Clean up org policy back to contentCapture: false
  await api("models.learning.policy.set", {
    scopeType: "organization",
    app: "*",
    structureCapture: true,
    contentCapture: false,
  });
  } finally {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
    await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConn.id } }).catch(() => undefined);
  }
});

test("Admin inspects Process Map bottlenecks, AI task participation, 6 measures, and S.1 department suppression", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const importedUserIds: string[] = [];
  let smallDeptId: string | undefined;
  let stubConnId: string | undefined;
  try {
    // The report counts everyone in the organization, including accounts created by earlier tests.
    await workTogetherInNewOrganization(hedy, grace, `Process reporting ${Date.now()}`);
    await accountsCall(hedy, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
    const stubConn = await accountsCall<{ id: string }>(hedy, "models.connection.create", {
      preset: "self-hosted",
      name: "ProcessOps Accounts Stub",
      address: "http://127.0.0.1:1/v1",
      models: ["stub-chat"],
      private: true,
    });
    stubConnId = stubConn.id;
    const stamp = Date.now().toString(36);
    const existing = await accountsCall<{ userId: string; state: string; role: string }[]>(hedy, "organization.member.list", {});
    const activeNonGuest = existing.filter((m) => m.state === "active" && m.role !== "guest").length;
    if (activeNonGuest < 12) {
      const needed = 12 - activeNonGuest;
      const csvLines = ["email,name,role"];
      for (let i = 1; i <= needed; i++) {
        csvLines.push(`proc-ops-${stamp}-${i}@example.com,Process Member ${i},member`);
      }
      const imported = await accountsCall<{ rows: { userId?: string; action: string }[] }>(hedy, "organization.member.import.csv", {
        csv: csvLines.join("\n"),
        dryRun: false,
      });
      for (const row of imported.rows) {
        if (row.userId && row.action === "create") importedUserIds.push(row.userId);
      }
    }

    // Create a small department (1 member -> < 10) to verify Part S.1 suppression on department filter!
    const smallDept = await accountsCall<{ id: string }>(hedy, "organization.department.create", { name: `Boutique Legal ${stamp}` });
    smallDeptId = smallDept.id;
    if (importedUserIds[0]) {
      await accountsCall(hedy, "organization.member.departments.set", {
        userId: importedUserIds[0],
        primaryDepartmentId: smallDept.id,
      });
    }

    // Register a process with a clear slowest bottleneck step (`legal_review`) and AI task step (`ai_routing`)
    const procSlug = `contract-review-${stamp}`;
    const procRes = await accountsCall<{ process: { id: string } }>(hedy, "models.process.register", {
      slug: procSlug,
      name: `Contract Review ${stamp}`,
      steps: [
        { id: "intake", name: "Sales Intake", app: "forms", transitionsTo: ["ai_routing"] },
        { id: "ai_routing", name: "AI Clause Routing", app: "copilot", aiTaskId: `routing-${stamp}`, transitionsTo: ["legal_review"] },
        { id: "legal_review", name: "Legal Counsel Review", app: "approvals", transitionsTo: ["sign"] },
        { id: "sign", name: "Signature", app: "approvals", transitionsTo: [] },
      ],
    });
    const nowMs = Date.now();
    await accountsCall(hedy, "models.process.instance.record", {
      processId: procRes.process.id,
      correlationId: `cr-e2e-${stamp}-1`,
      startedAt: nowMs - 16_000_000,
      completedAt: nowMs - 500_000,
      reworkCount: 0,
      modelCostUsd: 0.025,
      satisfactionScore: 4.6,
      outcome: "completed",
      stepDurationsMs: { intake: 180_000, ai_routing: 45_000, legal_review: 12_000_000, sign: 240_000 },
    });

    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Processes", exact: true }).click();
    const procPage = hedy.getByRole("region", { name: "Processes", exact: true });
    await expect(procPage).toBeVisible();

    // Inspect the registered process map & 6 M.2 measures
    const procRow = procPage.locator("tbody tr", { hasText: `Contract Review ${stamp}` }).first();
    await expect(procRow).toBeVisible();
    await procRow.getByRole("button", { name: "Inspect map & measures" }).click();

    const mapRegion = procPage.getByRole("region", { name: "Process map" });
    await expect(mapRegion).toBeVisible();
    await expect(mapRegion.getByText(/12 people/i)).toBeVisible();
    await expect(mapRegion.getByRole("region", { name: "Outcome measures" })).toBeVisible();
    await expect(mapRegion.locator("svg.md-process-svg")).toBeVisible();

    // Slowest bottleneck step (`legal_review`) and AI task step (`ai_routing`) must be highlighted!
    await expect(mapRegion.locator('[data-step-id="legal_review"][data-slowest="true"]')).toContainText("Slowest step");
    await expect(mapRegion.locator('[data-step-id="ai_routing"][data-has-ai="true"]')).toContainText("AI task");

    // All 5 M.2 SLO fields are exposed and save cleanly!
    const sloForm = mapRegion.getByRole("form", { name: "Process SLOs" });
    await sloForm.getByLabel("First-pass yield").fill("0.9");
    await sloForm.getByLabel("Max cycle time (hours)").fill("24");
    await sloForm.getByLabel("Overdue share").fill("0.05");
    await sloForm.getByLabel("Max cost / case (USD)").fill("0.25");
    await sloForm.getByLabel("Satisfaction").fill("4.2");
    await sloForm.getByRole("button", { name: "Save SLO" }).click();
    await expect(procPage.getByRole("status")).toContainText("Process SLO targets saved.");

    // M.6 Redacted Trace Viewer drawer opens for models.trace.read holders with NO per-person filter!
    await procPage.getByRole("button", { name: "View redacted traces" }).click();
    const traceDrawer = procPage.getByRole("region", { name: "Redacted model call traces" });
    await expect(traceDrawer).toBeVisible();
    await expect(traceDrawer).toContainText(/per-person filtering is disabled/i);
    await traceDrawer.getByRole("button", { name: "Close" }).click();
    await expect(traceDrawer).toBeHidden();

    // Filter by the small department (< 10 members) -> strictly suppressed ("Fewer than 10 people")
    // AND Owner Decision A2: exact numeric headcount MUST NOT be shown on suppressed UI rows!
    await mapRegion.getByLabel("Filter by department").selectOption(smallDept.id);
    const suppressedProcessBox = mapRegion.locator('[data-suppressed="true"]');
    await expect(suppressedProcessBox).toContainText(`Boutique Legal ${stamp}`);
    await expect(suppressedProcessBox).toContainText(/Fewer than 10 people/i);
    await expect(suppressedProcessBox).not.toContainText(/1 people/i);
    await expect(mapRegion.locator("svg.md-process-svg")).toHaveCount(0);

    // Also verify Admin › Apps › AI models › Learning shows unsuppressed org KPIs (>= 12 members),
    // includes the `Discard rate` column in the per-department table, AND hides exact numeric headcount
    // on the suppressed "Boutique Legal" row (Owner Decision A2)!
    await visit(hedy, "#/admin/p/models.ai/learning");
    const learningOverview = hedy.getByRole("region", { name: "Learning loop overview" });
    await expect(learningOverview).toBeVisible();
    await expect(learningOverview).toContainText("Confirm rate");
    await expect(learningOverview.locator("table thead")).toContainText("Discard rate");
    const smallDeptRow = learningOverview.locator("tbody tr", { hasText: `Boutique Legal ${stamp}` });
    await expect(smallDeptRow).toContainText(/Fewer than 10 people/i);
    await expect(smallDeptRow).not.toContainText(/1 people/i);

    // Verify self-service erasure on `#/my-learning` in this isolated `prepareAccounts` workspace!
    await visit(hedy, "#/my-learning");
    const hedyMine = hedy.getByRole("main", { name: "What of my work was used for learning" });
    const erasureCard = hedyMine.getByRole("region", { name: "Erase my learning data" });
    await erasureCard.getByLabel("Reason (optional)").fill("Verify self-service erasure in E2E");
    await erasureCard.getByRole("button", { name: "Request erasure" }).click();
    await expect(hedyMine.getByRole("status").first()).toContainText(/Erasure recorded:/i);
    await expect(hedyMine).toContainText(/Erasure active/i);
  } finally {
    for (const userId of importedUserIds) {
      await accountsCall(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    if (smallDeptId) {
      await accountsCall(hedy, "organization.department.archive", { id: smallDeptId }).catch(() => undefined);
    }
    if (stubConnId) {
      await accountsCall(hedy, "models.connection.remove", { id: stubConnId }).catch(() => undefined);
    }
    await accountsCall(hedy, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: false }).catch(() => undefined);
    await closeAccounts(pages);
  }
});
