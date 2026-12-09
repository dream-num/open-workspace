import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { configureMinutes } from "../apps/api/src/minutes.testing.ts";
import { finishedRecording } from "../apps/api/src/transcription.testing.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { api as accountsApi, call as accountsCall, closeAccounts, PAGE as ACCOUNTS_PAGE, prepareAccounts, visit, workIn } from "./support/accounts";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * Supplementary Requirement X (BP69; decision 0082) — End-to-End Chrome verification:
 * 1. Quiet Level 2 Good/Bad controls on Copilot answers & Meeting Minutes summaries (low-emphasis
 *    idle opacity, single-click "Good" with no follow-up, "Bad" revealing all 7 one-tap reason
 *    chips + optional note + submission with zero double-counting, plus X.2 implicit copy signal).
 * 2. Admin creates a targeted Level 3 feedback request in Admin › Apps › AI models › Learning
 *    naming IT as asker for Sales; targeted Sales member sees the inline non-modal banner naming IT
 *    and can submit or dismiss; non-Sales member does NOT see it; Admin sees S.1 suppression for
 *    departments < 5 and stops the request.
 * 3. Candidate evaluation case appears in Admin › Apps › AI models › Learning for "Bad" + note
 *    with zero user identity and can be accepted for M.4 replay; Releases tab exposes the
 *    `Max "Bad" feedback rate (%)` guardrail and one-click rollout feedback request offer.
 * 4. Personal Settings (`#/my-learning`): toggling off feedback requests persists across reloads
 *    and hides Level 3 banners while keeping Level 2 controls; user views & deletes own feedback
 *    so it disappears from both My AI Feedback and Admin candidate datasets.
 * 5. No-model gating (Decision 0054 / X.7): with no AI model configured, zero feedback controls,
 *    zero Level 3 banners, zero feedback settings, and zero HTTP >= 400 responses occur.
 */

const SHOT_DIR = process.env.CAPTURE_SCREENSHOT_DIR;

async function captureShot(page: Page, name: string) {
  const bytes = await page.screenshot({ fullPage: false });
  await test.info().attach(name, { body: bytes, contentType: "image/png" });
  if (SHOT_DIR) {
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(join(SHOT_DIR, name), bytes);
  }
}

async function ensureAllHoursWorking(page: Page) {
  const list = await accountsCall<{ id: string; version: number }[]>(page, "calendar.businesscalendar.list", {});
  const session = await (await page.request.get(accountsApi("session"))).json() as { principal: { user: { id: string } } };
  const mine = list.find((c) => c.id === `person:${session.principal.user.id}`);
  await accountsCall(page, "calendar.workinghours.save", {
    expectedVersion: mine?.version ?? 0,
    rules: {
      timeZone: "UTC",
      workingDays: [1, 2, 3, 4, 5, 6, 7],
      hours: [{ start: "00:00", end: "23:59" }],
      holidays: [],
      exceptions: [],
    },
  });
}

async function clearCopilotSessions(page: Page) {
  const sessions = await accountsCall<{ id: string }[]>(page, "copilot.session.list", { limit: 100 });
  for (const s of sessions) {
    await accountsCall(page, "copilot.session.remove", { id: s.id });
  }
}

const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function inviteSignedInMember(browser: Browser, admin: Page, email: string, name: string): Promise<{
  page: Page;
  context: BrowserContext;
  userId: string;
}> {
  const invited = await accountsCall<{ link: string }>(admin, "organization.invitation.create", {
    email,
    role: "member",
    link: true,
  });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const created = await page.request.post(accountsApi("account/create"), {
    data: { token, name, password: madePassword() },
    headers: { origin: ACCOUNTS_PAGE },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const session = await (await page.request.get(accountsApi("session"))).json() as { principal: { user: { id: string } } };
  return { page, context, userId: session.principal.user.id };
}

const ALL_SEVEN_REASONS = [
  "Inaccurate",
  "Out of date",
  "Missing sources",
  "Not what I asked",
  "Unsafe or inappropriate",
  "Tone or style",
  "Other",
] as const;

test("BP69: quiet Level 2 controls, targeted Level 3 requests, Admin Learning & Rollouts, My Learning opt-out/delete, and no-model gating", async ({ browser }) => {
  test.setTimeout(180_000);
  const stub = await startModelStub();
  const accounts = await prepareAccounts(browser);
  const [hedy] = accounts;
  const extraContexts: BrowserContext[] = [];
  const extraUserIds: string[] = [];
  let connectionId: string | undefined;
  let activeOrgId = "default";
  let noModelOrgId: string | undefined;

  const scriptModel = async (responses: object[]) => {
    const res = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses }),
    });
    expect(res.ok).toBe(true);
  };

  try {
    const stamp = Date.now();
    // Create a clean organization with a configured model so tests are completely isolated.
    const activeOrg = await accountsCall<{ id: string }>(hedy, "organization.organization.create", {
      name: `Feedback E2E Org ${stamp}`,
    });
    activeOrgId = activeOrg.id;
    await workIn(hedy, activeOrgId);
    // BP93: Enable `ai.operations` (default OFF) before exercising Learning, Releases & My Learning UI.
    await accountsCall(hedy, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });

    const salesMemberName = `Feedback Sales ${stamp}`;
    const otherMemberName = `Feedback Other ${stamp}`;
    const salesMember = await inviteSignedInMember(browser, hedy, `sales-fb-${stamp}@example.com`, salesMemberName);
    extraContexts.push(salesMember.context);
    extraUserIds.push(salesMember.userId);
    const otherMember = await inviteSignedInMember(browser, hedy, `other-fb-${stamp}@example.com`, otherMemberName);
    extraContexts.push(otherMember.context);
    extraUserIds.push(otherMember.userId);
    const ada = salesMember.page;
    const grace = otherMember.page;

    // Ensure members have 24/7 working hours so Calendar free/busy never suppresses prompts outside 9-5 UTC.
    await ensureAllHoursWorking(ada);
    await ensureAllHoursWorking(grace);
    await ensureAllHoursWorking(hedy);

    // Put Ada in a small Sales department (1 member -> strictly < 5 for S.1 suppression check!). Grace stays outside Sales.
    const salesDeptName = `Sales ${stamp}`;
    const salesDept = await accountsCall<{ id: string }>(hedy, "organization.department.create", { name: salesDeptName });
    await accountsCall(hedy, "organization.member.departments.set", {
      userId: salesMember.userId,
      primaryDepartmentId: salesDept.id,
    });

    // Configure model stub and enable Copilot in the active org.
    const conn = await accountsCall<{ id: string }>(hedy, "models.connection.create", {
      preset: "openai-compatible",
      name: `Feedback Stub ${stamp}`,
      address: stub.url,
      key: STUB_KEY,
    });
    connectionId = conn.id;
    await accountsCall(hedy, "models.connection.test", { id: conn.id });
    await accountsCall(hedy, "models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnWithDefaults((id, input) => accountsCall(hedy, id, input), ["copilot.assistant"]);

    // =========================================================================
    // 1. Quiet Level 2 Good/Bad controls on Copilot answers (Light & Dark mode)
    // =========================================================================
    await ada.setViewportSize({ width: 1440, height: 900 });
    await clearCopilotSessions(ada);
    await scriptModel([
      { text: "Quarterly onboarding checklist is complete and synced with HR." },
      { text: "Q3 revenue reached 12 million based on the archived deck." },
    ]);

    await visit(ada, "#/files");
    await ada.locator('button[data-panel="copilot"]').click();
    const side = ada.getByRole("complementary", { name: /^Ask / });
    await expect(side).toBeVisible();

    const composer = side.getByRole("textbox", { name: /^Ask / });
    await composer.fill("Summarize onboarding status");
    await side.getByRole("button", { name: "Send", exact: true }).click();
    const firstTurn = side.locator(".cp-turn").first();
    await expect(firstTurn).toContainText("Quarterly onboarding checklist is complete");

    // Verify Level 2 quiet controls render with muted opacity before interaction.
    const firstControls = firstTurn.getByTestId("ai-feedback-controls");
    await expect(firstControls).toBeVisible();
    const idleOpacity = await firstControls.locator(".ow-fb-row").evaluate((el) => parseFloat(getComputedStyle(el).opacity));
    expect(idleOpacity).toBeLessThan(0.95);

    // Single click on "Good" records immediately, asks nothing more, and displays acknowledgement.
    await firstControls.getByTestId("ai-feedback-good").click();
    await expect(firstControls.getByTestId("ai-feedback-ack")).toContainText("Thanks for the feedback");
    await expect(firstControls.getByTestId("ai-feedback-bad-panel")).toHaveCount(0);

    // Also trigger X.2 implicit "copied" signal via Copy answer button.
    await firstTurn.getByTestId("copilot-copy-answer").click();

    // Ask second question and test "Bad" revealing all 7 one-tap reason chips + optional note!
    await composer.fill("What was Q3 revenue?");
    await side.getByRole("button", { name: "Send", exact: true }).click();
    const secondTurn = side.locator(".cp-turn").nth(1);
    await expect(secondTurn).toContainText("Q3 revenue reached 12 million");

    const secondControls = secondTurn.getByTestId("ai-feedback-controls");
    await secondControls.getByTestId("ai-feedback-bad").click();
    const badPanel = secondControls.getByTestId("ai-feedback-bad-panel");
    await expect(badPanel).toBeVisible();

    for (const reasonLabel of ALL_SEVEN_REASONS) {
      await expect(badPanel.getByRole("button", { name: reasonLabel, exact: true })).toBeVisible();
    }

    // Select two reason chips + type optional note, then capture Light & Dark screenshots!
    await badPanel.getByTestId("ai-feedback-reason-inaccurate").click();
    await badPanel.getByTestId("ai-feedback-reason-out_of_date").click();
    const badNote = `Q3 revenue figure is outdated by two quarters (${stamp}).`;
    await badPanel.getByTestId("ai-feedback-note").fill(badNote);
    await captureShot(ada, "bp69-level2-copilot-light.png");

    // Verify dark mode contrast & layout for quiet controls + Bad chips!
    await ada.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect.poll(async () => badPanel.getByTestId("ai-feedback-note").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(19, 19, 20)");
    await expect.poll(async () => secondControls.getByTestId("ai-feedback-bad").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(8, 66, 160)");
    await captureShot(ada, "bp69-level2-copilot-dark.png");
    await ada.evaluate(() => { delete document.documentElement.dataset.theme; });

    await badPanel.getByTestId("ai-feedback-submit-details").click();
    await expect(badPanel).toBeHidden();
    await expect(secondControls.getByTestId("ai-feedback-ack")).toContainText("Thanks for the feedback");

    // Re-clicking "Bad" reopens the details strip cleanly WITHOUT wiping the saved note/reasons!
    await secondControls.getByTestId("ai-feedback-bad").click();
    await expect(secondControls.getByTestId("ai-feedback-bad-panel")).toBeVisible();
    await expect(secondControls.getByTestId("ai-feedback-note")).toHaveValue(badNote);
    await secondControls.getByTestId("ai-feedback-bad").click();
    await expect(secondControls.getByTestId("ai-feedback-bad-panel")).toHaveCount(0);

    // Verify strictly 2 explicit records (1 good, 1 refined bad with note — zero double-counting!) + 1 implicit copied signal.
    const adaExplicit = await accountsCall<{ items: { id: string; verdict?: string; reasons: string[]; note?: string }[] }>(
      ada,
      "copilot.feedback.list",
      { includeImplicit: false },
    );
    expect(adaExplicit.items).toHaveLength(2);
    const savedBad = adaExplicit.items.find((item) => item.verdict === "bad");
    expect(savedBad?.reasons).toEqual(expect.arrayContaining(["inaccurate", "out_of_date"]));
    expect(savedBad?.note).toBe(badNote);

    const adaAll = await accountsCall<{ items: { implicitSignal?: string }[] }>(
      ada,
      "copilot.feedback.list",
      { includeImplicit: true },
    );
    expect(adaAll.items.some((item) => item.implicitSignal === "copied")).toBe(true);

    // =========================================================================
    // 2. Admin Learning Dashboard: Feedback Stats (S.1 suppression), Level 3
    //    Feedback Request creation (IT -> Sales), and Eval Candidates!
    // =========================================================================
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin/p/models.ai/learning");
    const learningRegion = hedy.getByRole("region", { name: "Learning data" });
    await expect(learningRegion).toBeVisible();

    // Feedback Quality & Reasons card displays S.1 suppression for org (< 10) with NO raw counts or misleading empty breakdown tables!
    const fbStatsCard = learningRegion.getByTestId("learning-feedback-stats");
    await expect(fbStatsCard).toBeVisible();
    const overallBox = fbStatsCard.getByTestId("learning-feedback-overall");
    await expect(overallBox).toHaveAttribute("data-suppressed", "true");
    await expect(overallBox).toContainText(/Hidden \(fewer than \d+ people\)/i);
    await expect(fbStatsCard.getByTestId("learning-feedback-by-department")).toHaveCount(0);
    await expect(fbStatsCard.getByTestId("learning-feedback-by-task")).toHaveCount(0);

    // Candidate Evaluation Cases section shows the member's "Bad" + note WITHOUT exposing reporter identity!
    const candidatesCard = learningRegion.getByTestId("learning-feedback-candidates");
    await expect(candidatesCard).toBeVisible();
    const candItem = candidatesCard.locator(".md-fb-candidate", { hasText: badNote });
    await expect(candItem).toBeVisible();
    await expect(candItem).not.toContainText(salesMemberName);
    await expect(candItem).not.toContainText(`sales-fb-${stamp}@example.com`);

    // Admin creates a targeted Level 3 feedback request naming "IT" for Sales on feature "copilot"!
    // Submit button stays disabled until at least one target department or group is selected.
    const requestsCard = learningRegion.getByTestId("learning-feedback-requests");
    await expect(requestsCard).toBeVisible();
    await requestsCard.getByLabel("Who is asking").fill("IT");
    await requestsCard.getByLabel("Target type").selectOption("feature");
    await requestsCard.getByLabel("Target ID").fill("copilot");
    await requestsCard.getByLabel("Target name").fill("Copilot assistant");
    await expect(requestsCard.getByTestId("feedback-request-audience-hint")).toBeVisible();
    await expect(requestsCard.getByTestId("create-feedback-request-submit")).toBeDisabled();
    await requestsCard.getByLabel("Target department").selectOption(salesDept.id);
    await expect(requestsCard.getByTestId("create-feedback-request-submit")).toBeEnabled();
    await requestsCard.getByLabel("Question (optional)").fill("Was this assistant response useful?");
    await requestsCard.getByTestId("create-feedback-request-submit").click();
    await expect(learningRegion.getByRole("status")).toContainText("Targeted feedback request started.");

    const reqRow = requestsCard.locator("tbody tr", { hasText: "Copilot assistant" }).first();
    await expect(reqRow).toBeVisible();
    await expect(reqRow).toContainText("IT");
    await expect(reqRow).toContainText(salesDeptName);
    await expect(reqRow).toHaveAttribute("data-request-status", "active");

    // Capture Admin Learning Feedback Dashboard screenshots (Stats, Requests & Candidate Evaluation Cases)!
    await fbStatsCard.scrollIntoViewIfNeeded();
    await captureShot(hedy, "bp69-admin-learning-feedback.png");
    await candidatesCard.scrollIntoViewIfNeeded();
    await captureShot(hedy, "bp69-admin-learning-requests-candidates.png");

    // Verify Releases tab exposes Max "Bad" feedback rate (%) guardrail & one-click rollout feedback request offer!
    await visit(hedy, "#/admin/p/models.ai/releases");
    const releasesRegion = hedy.getByRole("region", { name: "Releases", exact: true });
    await expect(releasesRegion).toBeVisible();
    const relName = `Feedback Guardrail Release ${stamp}`;
    const proposeCard = releasesRegion.getByRole("region", { name: "Propose new release" });
    await proposeCard.getByLabel("Release name").fill(relName);
    await proposeCard.getByRole("button", { name: "Propose release" }).click();
    await expect(releasesRegion.getByRole("status")).toContainText(/Proposed release v/i);

    const relRow = releasesRegion.locator("tbody tr", { hasText: relName }).first();
    await relRow.getByRole("button", { name: "Run sandbox replay" }).click();
    await expect(relRow).toContainText("replay_passed");

    const rolloutCard = releasesRegion.getByRole("region", { name: "Department rollout & A/B experiment" });
    await rolloutCard.getByRole("combobox", { name: "Choose a replay-passed release" }).selectOption({ label: `v1 · ${relName}` });
    await rolloutCard.getByRole("combobox", { name: "Department" }).selectOption(salesDept.id);
    await rolloutCard.getByTestId("rollout-max-bad-feedback-rate").fill("25");
    await rolloutCard.getByRole("button", { name: "Start rollout" }).click();
    const offerBanner = rolloutCard.getByTestId("rollout-feedback-offer");
    await expect(offerBanner).toBeVisible();
    await offerBanner.getByTestId("rollout-start-feedback-request").click();
    await expect(releasesRegion.getByRole("status")).toContainText("Targeted feedback request started for the rollout departments.");

    // Return to Admin Learning and accept the candidate evaluation case for M.4 sandbox replay!
    await visit(hedy, "#/admin/p/models.ai/learning");
    const learningAcceptRegion = hedy.getByRole("region", { name: "Learning data" });
    const candidatesCard2 = learningAcceptRegion.getByTestId("learning-feedback-candidates");
    const candItem2 = candidatesCard2.locator(".md-fb-candidate", { hasText: badNote });
    await expect(candItem2).toBeVisible();
    await candItem2.getByTestId("feedback-candidate-accept").click();
    await expect(learningAcceptRegion.getByRole("status")).toContainText("Candidate accepted for sandbox replay checks.");
    await candidatesCard2.getByLabel("Status").selectOption("accepted");
    await expect(candidatesCard2.locator(".md-fb-candidate", { hasText: badNote })).toBeVisible();

    // =========================================================================
    // 3. Targeted Sales user (Ada) sees inline non-modal Level 3 banner naming IT;
    //    non-Sales user (Grace) does NOT see it!
    // =========================================================================
    await scriptModel([
      { text: "Sales pipeline summary for Q4 looks strong." },
      { text: "Engineering sprint roadmap is on track." },
    ]);

    // Non-Sales user (Grace) asks Copilot -> sees Level 2 controls, ZERO Level 3 banner!
    await grace.setViewportSize({ width: 1440, height: 900 });
    await clearCopilotSessions(grace);
    await visit(grace, "#/files");
    await grace.locator('button[data-panel="copilot"]').click();
    const graceSide = grace.getByRole("complementary", { name: /^Ask / });
    await graceSide.getByRole("textbox", { name: /^Ask / }).fill("Summarize Q4 pipeline");
    await graceSide.getByRole("button", { name: "Send", exact: true }).click();
    await expect(graceSide.locator(".cp-turn").first()).toContainText("Sales pipeline summary");
    await expect(graceSide.getByTestId("ai-feedback-controls").first()).toBeVisible();
    await expect(graceSide.getByTestId("ai-feedback-request-bar")).toHaveCount(0);

    // Targeted Sales user (Ada) asks Copilot -> sees inline non-modal Level 3 bar naming IT!
    await clearCopilotSessions(ada);
    await visit(ada, "#/files");
    await ada.locator('button[data-panel="copilot"]').click();
    const adaSide2 = ada.getByRole("complementary", { name: /^Ask / });
    await adaSide2.getByRole("textbox", { name: /^Ask / }).fill("Check roadmap status");
    await adaSide2.getByRole("button", { name: "Send", exact: true }).click();
    const adaTurn = adaSide2.locator(".cp-turn").first();
    await expect(adaTurn).toContainText("Engineering sprint roadmap is on track.");

    const reqBar = adaTurn.getByTestId("ai-feedback-request-bar");
    await expect(reqBar).toBeVisible();
    // Strictly inline non-modal region (never a dialog/modal!) naming IT!
    await expect(reqBar).toHaveAttribute("role", "region");
    await expect(ada.getByRole("dialog")).toHaveCount(0);
    await expect(reqBar).toContainText("IT is collecting feedback on Copilot assistant");
    await expect(reqBar).toContainText("Was this assistant response useful?");
    await captureShot(ada, "bp69-level3-inline-request-bar.png");

    // Dismissing the banner disappears silently!
    await reqBar.getByTestId("ai-feedback-request-dismiss").click();
    await expect(reqBar).toBeHidden();

    // Admin stops the feedback request in Admin › Apps › AI models › Learning!
    await visit(hedy, "#/admin/p/models.ai/learning");
    const stopCard = hedy.getByTestId("learning-feedback-requests");
    const activeRow = stopCard.locator("tbody tr", { hasText: "Copilot assistant" }).first();
    await activeRow.getByTestId("stop-feedback-request").click();
    await expect(activeRow).toHaveAttribute("data-request-status", "stopped");

    // =========================================================================
    // 4. Personal Settings (`#/my-learning`): opt-out toggle persists & hides Level 3
    //    while keeping Level 2; view & delete own feedback from every dataset!
    // =========================================================================
    await visit(ada, "#/my-learning");
    const mineMain = ada.getByRole("main", { name: "What of my work was used for learning" });
    await expect(mineMain).toBeVisible();

    const prefsToggle = mineMain.getByTestId("my-feedback-requests-toggle");
    await expect(prefsToggle).toBeChecked();
    const feedbackListCard = mineMain.getByTestId("my-feedback-list");
    await expect(feedbackListCard).toContainText(badNote);
    await feedbackListCard.scrollIntoViewIfNeeded();
    await captureShot(ada, "bp69-my-learning-feedback.png");

    // Turn off targeted feedback requests and verify persistence across reload!
    await prefsToggle.uncheck();
    await expect(mineMain.getByRole("status")).toContainText("Feedback request preference saved.");
    await visit(ada, "#/my-learning");
    const mineAfterReload = ada.getByRole("main", { name: "What of my work was used for learning" });
    await expect(mineAfterReload.getByTestId("my-feedback-requests-toggle")).not.toBeChecked();

    // Even if Admin creates a fresh active request, opted-out Ada sees ZERO Level 3 banner while Level 2 controls remain!
    await accountsCall(hedy, "copilot.feedbackRequest.create", {
      askerLabel: "IT",
      targetKind: "feature",
      targetId: "copilot",
      targetLabel: "Copilot check 2",
      targetDepartments: [salesDept.id],
      endsAt: Date.now() + 3 * 86_400_000,
    });
    await scriptModel([{ text: "Opted-out member still gets quiet Level 2 controls." }]);
    await clearCopilotSessions(ada);
    await visit(ada, "#/files");
    await ada.locator('button[data-panel="copilot"]').click();
    const adaSide3 = ada.getByRole("complementary", { name: /^Ask / });
    await adaSide3.getByRole("textbox", { name: /^Ask / }).fill("Confirm quiet controls");
    await adaSide3.getByRole("button", { name: "Send", exact: true }).click();
    await expect(adaSide3.locator(".cp-turn").first()).toContainText("Opted-out member still gets quiet Level 2 controls.");
    await expect(adaSide3.getByTestId("ai-feedback-controls").first()).toBeVisible();
    await expect(adaSide3.getByTestId("ai-feedback-request-bar")).toHaveCount(0);

    // Delete the "Bad" + note feedback entry in `#/my-learning` and verify it disappears from BOTH My Learning & Admin candidates!
    await visit(ada, "#/my-learning");
    const mineList = ada.getByTestId("my-feedback-list");
    const badRow = mineList.locator("tbody tr", { hasText: badNote });
    await expect(badRow).toBeVisible();
    await badRow.getByTestId("my-feedback-delete").click();
    await expect(ada.getByRole("main").getByRole("status")).toContainText("Feedback deleted from every dataset.");
    await expect(mineList.locator("tbody tr", { hasText: badNote })).toHaveCount(0);

    const adminCandidatesAfter = await accountsCall<{ candidates: { note: string }[] }>(
      hedy,
      "copilot.feedback.candidates.list",
      { state: "accepted" },
    );
    expect(adminCandidatesAfter.candidates.some((c) => c.note === badNote)).toBe(false);

    // =========================================================================
    // 5. No-model gating (X.7 / P.3 / Decision 0054): ZERO controls, banners,
    //    settings, and ZERO HTTP >= 400 errors!
    // =========================================================================
    if (connectionId) {
      await workIn(hedy, activeOrgId);
      await turnOff((id, input) => accountsCall(hedy, id, input), ["copilot.assistant"]);
      await accountsCall(hedy, "models.connection.remove", { id: connectionId });
      connectionId = undefined;
    }
    const emptyOrg = await accountsCall<{ id: string }>(hedy, "organization.organization.create", {
      name: `No Model Feedback Org ${stamp}`,
    });
    noModelOrgId = emptyOrg.id;
    await workIn(hedy, noModelOrgId);

    const httpErrors: string[] = [];
    const onResponse = (res: { status(): number; url(): string }) => {
      if (res.status() >= 400 && !res.url().includes("favicon")) {
        httpErrors.push(`${res.status()} ${res.url()}`);
      }
    };
    hedy.on("response", onResponse);
    try {
      await visit(hedy, "#/my-learning");
      await expect(hedy.getByRole("main", { name: "What of my work was used for learning" })).toBeVisible();
      await expect(hedy.getByTestId("my-learning-no-model")).toBeVisible();
      await expect(hedy.getByTestId("my-feedback-requests-toggle")).toHaveCount(0);
      await expect(hedy.getByTestId("my-feedback-list")).toHaveCount(0);

      await visit(hedy, "#/admin/p/models.ai/learning");
      await expect(hedy.getByTestId("models-tab-no-model")).toBeVisible();
      await expect(hedy.getByTestId("learning-feedback-stats")).toHaveCount(0);
      await expect(hedy.getByTestId("learning-feedback-requests")).toHaveCount(0);
      await expect(hedy.getByTestId("learning-feedback-candidates")).toHaveCount(0);

      await visit(hedy, "#/files");
      await hedy.locator('button[data-panel="copilot"]').click();
      await expect(hedy.getByRole("complementary", { name: /^Ask / })).toBeVisible();
      await expect(hedy.getByTestId("ai-feedback-controls")).toHaveCount(0);
      await expect(hedy.getByTestId("ai-feedback-request-bar")).toHaveCount(0);
      await expect(hedy.getByTestId("ai-report-problem-menu")).toHaveCount(0);

      expect(httpErrors, "No HTTP >= 400 responses allowed when no AI model is configured").toEqual([]);
    } finally {
      hedy.off("response", onResponse);
    }
  } finally {
    if (connectionId) {
      await workIn(hedy, activeOrgId).catch(() => undefined);
      await turnOff((id, input) => accountsCall(hedy, id, input), ["copilot.assistant"]).catch(() => undefined);
      await accountsCall(hedy, "models.connection.remove", { id: connectionId }).catch(() => undefined);
    }
    await workIn(hedy, "default").catch(() => undefined);
    for (const userId of extraUserIds) {
      await accountsCall(hedy, "organization.member.remove", { userId }).catch(() => undefined);
    }
    await Promise.all(extraContexts.map((ctx) => ctx.close().catch(() => undefined)));
    await closeAccounts(accounts);
    await stub.close();
  }
});

test("BP69: quiet Level 2 feedback controls and Level 3 inline banner work on Meeting Minutes summaries", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(CORE + ",files,drive,office,exchange,rtc,meet,recording,transcription,minutes,models,copilot", "embedded");
  const stub = await startModelStub();
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(async () => Boolean((await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id)).toBe(true);
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const { id } = await finishedRecording(db, server.blobs, principal.user.id, principal.workspace.id);
    const capture = await db.recordings.get(principal.workspace.id, id);
    expect(capture).toBeTruthy();
    await db.recordings.atomically((store) => store.put({
      ...capture!,
      revision: capture!.revision + 1,
      startedAt: Date.parse("2026-03-08T07:30:00Z"),
      originTimeZone: "UTC",
    }, capture!.revision));

    const callLocal = async (name: string, data: object = {}) => {
      const result = await page.request.post(server.origin + "/workspace-api/capabilities/" + name, {
        data,
        headers: { origin: server.origin },
      });
      return { body: await result.json(), status: result.status() };
    };
    await configureMinutes(callLocal, stub);

    // Ensure 24/7 working hours and a target department so Level 3 prompt targeting is deterministic.
    await callLocal("calendar.workinghours.save", {
      workingHours: {
        timeZone: "UTC",
        entries: [1, 2, 3, 4, 5, 6, 7].map((dayOfWeek) => ({ dayOfWeek, start: "00:00", end: "23:59" })),
      },
    });
    const opsDeptRes = await callLocal("organization.department.create", { name: "Operations" });
    expect(opsDeptRes.status, JSON.stringify(opsDeptRes.body)).toBe(200);
    const opsDeptId = (opsDeptRes.body as { id: string }).id;
    const assignDeptRes = await callLocal("organization.member.departments.set", {
      userId: principal.user.id,
      primaryDepartmentId: opsDeptId,
    });
    expect(assignDeptRes.status, JSON.stringify(assignDeptRes.body)).toBe(200);

    // Create an active Level 3 feedback request targeting "minutes" for Operations naming "Operations".
    const reqMade = await callLocal("copilot.feedbackRequest.create", {
      askerLabel: "Operations",
      targetKind: "feature",
      targetId: "minutes",
      targetLabel: "meeting minutes",
      targetDepartments: [opsDeptId],
      endsAt: Date.now() + 7 * 86_400_000,
      questionText: "Was this summary accurate?",
    });
    expect(reqMade.status, JSON.stringify(reqMade.body)).toBe(200);

    const fixture = `http://127.0.0.1:${stub.port}/stub/`;
    await page.request.post(fixture + "script", {
      data: {
        model: "whisper-1",
        responses: [{
          transcript: {
            text: "Approve the Q4 vendor budget tomorrow.",
            language: "en",
            duration: 0.12,
            segments: [{ type: "transcript.text.segment", id: "a", start: 0.01, end: 0.10, speaker: "A", text: "Approve the Q4 vendor budget tomorrow." }],
          },
        }],
      },
    });
    await page.request.post(fixture + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({ items: [{ kind: "decision", text: "Approved Q4 vendor budget", segments: ["mic-1:0"], due: null }] }),
        }],
      },
    });

    await page.goto("about:blank");
    await page.goto(server.origin + "/#/file/" + id);
    await page.getByRole("button", { name: "Generate transcript" }).click();
    const panel = page.getByRole("region", { name: "Meeting minutes" });
    await panel.getByRole("button", { name: "Generate meeting minutes" }).click();
    await expect(panel.getByText("Meeting minutes ready")).toBeVisible();
    await expect(panel.getByText("Approved Q4 vendor budget", { exact: true })).toBeVisible();

    // Level 2 quiet controls AND Level 3 inline banner appear on the ready meeting minutes summary!
    const minutesControls = panel.getByTestId("ai-feedback-controls");
    await expect(minutesControls).toBeVisible();
    const minutesReqBar = panel.getByTestId("ai-feedback-request-bar");
    await expect(minutesReqBar).toBeVisible();
    await expect(minutesReqBar).toContainText("Operations is collecting feedback on meeting minutes");
    await expect(minutesReqBar).toContainText("Was this summary accurate?");

    await minutesReqBar.getByTestId("ai-feedback-request-useful").click();
    await expect(panel.getByTestId("ai-feedback-request-ack")).toContainText("Thanks for the feedback");
  } finally {
    await db.close();
    await stub.close();
    await server.stop();
  }
});
