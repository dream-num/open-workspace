import { expect, test } from "@playwright/test";
import { expandAdmin } from "./support/admin";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run.ts";

/*
 * BP93 Chrome E2E — Admin › Account › Feature suites, Progressive Default Decisions UI Convergence,
 * Admin Navigation Gating, and Cross-App Menu / Launcher Enforcement.
 *
 * Runs cleanly against the production build with ZERO AI models configured (Part P.3):
 *   1. Out-of-the-box clean Defaults (`projects.core` ON, `projects.governance` OFF, `ai.extraction` OFF):
 *      - Decisions IS present in the App Launcher;
 *      - Decisions nav hides `"My inferred positions"`;
 *      - Decision detail shows concise Evidence + compact 1-line execution status (`outcome-status-compact`),
 *        while hiding `"As known at"` (`outcome-ladder-bitemporal`), `"Explain lineage"`, `"Same source"` counters,
 *        `ContextCompletenessCard`, and `ExtractionProposalsBanner`;
 *      - Members without an active role or scoped grant see no decision actions in Chat.
 *      - Admin nav shows `Feature suites` while hiding `Decision rights`, `Admin › Apps › Decisions`,
 *        and `Admin › Reporting › Decisions`.
 *   2. Toggles `Project governance` ON in `Admin › Account › Feature suites`:
 *      - Project reports appear while the legacy configuration stays out of the menu.
 *      - Decision detail now shows `"My inferred positions"`, `"As known at"` bitemporal time traveler,
 *        `"Explain lineage"`, and `ContextCompletenessCard`;
 *      - Governance alone does not add a proposal action to Chat.
 *   3. Toggles `Projects` OFF in `Admin › Account › Feature suites`:
 *      - Cascades `Project governance` OFF cleanly;
 *      - Decisions disappears from the App Launcher, and Chat hides `"Use as evidence…"` & `"Mark as a decision"`.
 */

test("BP93: Default Projects interface, Admin Feature Suites toggles, Governance unlock, and Projects cascade OFF", async ({ page }) => {
  test.setTimeout(150_000);
  const server = await freshServer(
    `${CORE},files,drive,chat,projects,notifications`,
    "off",
  );
  const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", {
    directory: server.data,
    url: server.databaseUrl,
  });

  const call = async <T = Record<string, unknown>>(name: string, data: object): Promise<T> => {
    const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${name}`, {
      headers: { origin: server.origin },
      data,
    });
    const body = await response.json();
    expect(response.status(), `${name}: ${JSON.stringify(body)}`).toBe(200);
    return body as T;
  };

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    const cleanSlate = page.getByRole("button", { name: "Continue with Clean Slate" });
    if (await cleanSlate.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await skipStarterPack(page);
    }

    const session = (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()) as {
      modelsConfigured?: boolean;
      enabledSuites?: string[];
      principal: { user: { id: string }; workspace: { id: string } };
    };
    const userId = session.principal.user.id;
    expect(session.modelsConfigured).toBe(false);
    expect(session.enabledSuites).toEqual(["workspace.core", "automation.flows", "projects.core"]);

    // Seed one working decision with one evidence item, plus one Chat space with one message.
    const decision = await call<{ id: string; options: Array<{ id: string }> }>("projects.decision.create", {
      question: "Approve lightweight Q1 rollout plan?",
      ownerId: userId,
      deciderIds: [userId],
      scope: "this_case_only",
      options: [{ title: "Staged rollout", summary: "Ship to pilot team first" }],
    });
    await call("projects.evidence.add", {
      decisionId: decision.id,
      optionId: decision.options[0]!.id,
      optionVersion: 1,
      kind: "fact",
      quote: { exact: "Pilot team signed off on staged rollout." },
      anchor: {
        resource: { workspace: session.principal.workspace.id, type: "projects.decision", id: decision.id },
        anchor: { kind: "decision", decisionId: decision.id },
      },
    });
    const room = await call<{ id: string }>("chat.conversation.create", {
      kind: "space",
      name: "BP93 Rollout Chat",
      people: [],
    });
    const msg = await call<{ id: string }>("chat.message.send", {
      conversation: room.id,
      text: "Pilot feedback looks great for staged rollout.",
    });

    // -------------------------------------------------------------------------
    // 1. Out-of-the-box defaults: clean Decisions UI + clean Chat + clean Admin
    // -------------------------------------------------------------------------
    await page.goto(`${server.origin}/#/projects`);
    await expect(page.getByRole("heading", { name: "My projects", exact: true })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("link", { name: "Approval and outcome records", exact: true }).click();
    await expect(page.getByRole("heading", { name: "All records" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("decisions-my-inferred-tab")).toHaveCount(0);

    // Direct navigation to `#/projects/my-inferred` falls back cleanly while projects.governance & ai.extraction are OFF
    await page.goto(`${server.origin}/#/projects/my-inferred`);
    await expect(page.getByRole("heading", { name: "All records" })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("decisions-my-inferred-section")).toHaveCount(0);

    // App Launcher shows Projects while projects.core is ON
    await page.getByRole("button", { name: "Apps" }).click();
    await expect(page.locator('.apps-group-grid a[href="#/projects"]')).toBeVisible();
    await page.keyboard.press("Escape");

    // Decision detail shows concise Evidence + compact 1-line execution status, hiding governance panels
    await page.goto(`${server.origin}/#/projects/${encodeURIComponent(decision.id)}`);
    await expect(page.getByTestId("decision-evidence-panel")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("outcome-status-compact")).toBeVisible();
    await expect(page.getByTestId("outcome-ladder-bitemporal")).toHaveCount(0);
    await expect(page.getByTestId("outcome-ladder-panel")).toHaveCount(0);
    await expect(page.locator('[data-testid^="evidence-explain-"]')).toHaveCount(0);
    await expect(page.getByTestId("evidence-independent-count")).toHaveCount(0);
    await expect(page.getByTestId("context-completeness-card")).toHaveCount(0);
    await expect(page.getByTestId("extraction-proposals-banner")).toHaveCount(0);

    // Deciding a decision on default `projects.core` still exposes lightweight `"Schedule review"` button
    await call("projects.decide", {
      decisionId: decision.id,
      optionId: decision.options[0]!.id,
      rationale: "Pilot team signed off on staged rollout.",
    });
    await page.reload();
    await expect(page.getByTestId("schedule-review-btn")).toBeVisible({ timeout: 20_000 });

    // A suite alone does not make every chat message a decision entry point.
    await page.goto(`${server.origin}/#/chat/c/${encodeURIComponent(room.id)}`);
    const chatMsg = page.getByRole("log", { name: "Messages" }).locator(`[id="message-${msg.id}"]`);
    await expect(chatMsg).toBeVisible({ timeout: 20_000 });
    await chatMsg.locator("[data-message-content]").hover();
    await chatMsg.getByRole("button", { name: "More options" }).click();
    await expect(chatMsg.getByTestId("chat-use-as-evidence")).toHaveCount(0);
    await expect(chatMsg.getByTestId("chat-make-decision")).toHaveCount(0);
    await expect(chatMsg.getByTestId("chat-propose-for-decision")).toHaveCount(0);
    await expect(chatMsg.getByTestId("decision-stance-bar")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Admin console hides the 3 governance pages while showing Feature suites
    await page.goto(`${server.origin}/#/admin/p/workspace.featureSuites`);
    await expect(page.getByTestId("admin-feature-suites-page")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("feature-suites-no-model-banner")).toBeVisible();
    await expect(page.getByTestId("feature-suite-requires-model-ai.assistant")).toBeVisible();
    const adminNav = page.locator("nav.ad-nav");
    await expect(adminNav.locator('a[href="#/admin/p/authorization.decisionRights"]')).toHaveCount(0);
    await expect(adminNav.locator('a[href="#/admin/p/projects.apps"]')).toHaveCount(0);
    await expect(adminNav.locator('a[href="#/admin/p/projects.reporting"]')).toHaveCount(0);

    // Creation policy belongs to Projects even when governance is off.
    await expandAdmin(page, "Apps", "Automation & projects");
    const projectsSettings = adminNav.locator('a[href="#/admin/p/projects.settings"]');
    await expect(adminNav.locator('a[href="#/admin/projects"]')).toHaveCount(0);
    await projectsSettings.click();
    await expect(page.getByTestId("goal-policy-mode-everyone")).toBeChecked();
    await page.getByTestId("goal-policy-mode-scoped").check();
    await page.getByTestId(`goal-policy-user-${userId}`).check();
    await page.getByTestId("goal-policy-save-btn").click();
    await expect(page.getByText("Project creation policy saved.")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId(`goal-policy-user-${userId}`)).toBeChecked();
    await page.goto(`${server.origin}/#/admin/p/workspace.featureSuites`);

    // -------------------------------------------------------------------------
    // 2. Toggle Project governance ON -> Admin pages & Governance panels unlock
    // -------------------------------------------------------------------------
    const govToggle = page.getByTestId("feature-suite-toggle-projects.governance");
    await expect(govToggle).not.toBeChecked();
    await govToggle.click();
    await expect(govToggle).toBeChecked({ timeout: 15_000 });
    await expandAdmin(page, "Directory");
    await expect(adminNav.locator('a[href="#/admin/p/authorization.decisionRights"]')).toHaveCount(0);
    await expandAdmin(page, "Apps", "Automation & projects");
    await expect(projectsSettings).toBeVisible();
    await expect(adminNav.locator('a[href="#/admin/p/projects.apps"]')).toHaveCount(0);
    await expandAdmin(page, "Reporting");
    await expect(adminNav.locator('a[href="#/admin/p/projects.reporting"]')).toBeVisible();
    await expect(adminNav.locator('a[href="#/admin/p/projects.reporting"]')).toHaveAccessibleName("Project reports");

    // Decision detail now shows My inferred positions, Explain lineage, As known at, and Context completeness
    await page.goto(`${server.origin}/#/projects/${encodeURIComponent(decision.id)}`);
    await expect(page.getByTestId("decisions-my-inferred-tab")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("outcome-ladder-bitemporal")).toBeVisible();
    await expect(page.locator('[data-testid^="evidence-explain-"]').first()).toBeVisible();
    await expect(page.getByTestId("evidence-independent-count")).toBeVisible();
    await expect(page.getByTestId("context-completeness-card")).toBeVisible();

    // Even with governance enabled, opening a discussion never starts a decision or polls for stances.
    const stanceReads: string[] = [];
    page.on("request", request => {
      if (/stance-proposals|projects\.stance\.list/.test(request.url())) stanceReads.push(request.url());
    });
    await page.goto(`${server.origin}/#/chat/c/${encodeURIComponent(room.id)}`);
    await expect(chatMsg).toBeVisible({ timeout: 20_000 });
    await chatMsg.locator("[data-message-content]").hover();
    await chatMsg.getByRole("button", { name: "More options" }).click();
    await expect(chatMsg.getByTestId("chat-propose-for-decision")).toHaveCount(0);
    await expect(chatMsg.getByTestId("chat-make-decision")).toHaveCount(0);
    await expect(chatMsg.getByTestId("decision-stance-bar")).toHaveCount(0);
    expect(stanceReads).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("chat-menu.png"), animations: "disabled" });
    await page.keyboard.press("Escape");

    // -------------------------------------------------------------------------
    // 3. Toggle Projects OFF -> cascades Governance OFF, hides Launcher & Chat menus
    // -------------------------------------------------------------------------
    await page.goto(`${server.origin}/#/admin/p/workspace.featureSuites`);
    await expect(page.getByTestId("admin-feature-suites-page")).toBeVisible({ timeout: 20_000 });
    const coreToggle = page.getByTestId("feature-suite-toggle-projects.core");
    await expect(coreToggle).toBeChecked();
    await coreToggle.click();
    await expect(coreToggle).not.toBeChecked({ timeout: 15_000 });
    await expect(govToggle).not.toBeChecked();
    await expect(adminNav.locator('a[href="#/admin/p/authorization.decisionRights"]')).toHaveCount(0);

    // App Launcher no longer shows Projects
    await page.getByRole("button", { name: "Apps" }).click();
    await expect(page.locator('.apps-group-grid a[href="#/projects"]')).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Chat message More menu no longer shows Use as evidence, Mark as a decision, or Propose for decision
    await page.goto(`${server.origin}/#/chat/c/${encodeURIComponent(room.id)}`);
    await expect(chatMsg).toBeVisible({ timeout: 20_000 });
    await chatMsg.locator("[data-message-content]").hover();
    await chatMsg.getByRole("button", { name: "More options" }).click();
    await expect(chatMsg.getByTestId("chat-use-as-evidence")).toHaveCount(0);
    await expect(chatMsg.getByTestId("chat-make-decision")).toHaveCount(0);
    await expect(chatMsg.getByTestId("chat-propose-for-decision")).toHaveCount(0);
  } finally {
    await db.close();
    await server.stop();
  }
});
