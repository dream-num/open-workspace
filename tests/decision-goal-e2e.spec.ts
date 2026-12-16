import { expect, test } from "@playwright/test";
import type {
  DecisionGoalRecord,
  DecisionIdentitySnapshot,
  GoalAdvisorFinding,
  GoalReportArtifact,
  GoalWatch,
} from "@open-workspace/core/decision-goals";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * ADR 0117 — End-to-End Decision Goal, Shared Decision Identity, Historical Snapshot,
 * Post-Decision Watchdog, Dual-Gated Attending Agent & Flexible Goal Reports Verification.
 *
 * Covers:
 *   1. Admin Goal Initiation Policy (`scoped`) hides decision UI from unauthorized members.
 *   2. Creating a Decision Goal grants live cross-app Decision Identity by role (`owner`/`decider`/`contributor` vs `observer`).
 *   3. Dual-gated reminder/ringer attending agent stays hidden & fails closed without an AI model.
 *   4. Asynchronous Decision Advisor catches cross-source numeric/term mismatches.
 *   5. Drive Approval locks Quote v2, unlocking & editing to v3 trips post-decision watch & brings forward BP76 review.
 *   6. Archiving the Goal & generating Smart Doc + Slides + Briefing Site with companion links and verified `[E#]` chain.
 *   7. Read-only live-authorized `viewer` opens generated Smart Doc -> expands "Attached Decision Chain" ->
 *      clicks `[E1]` Quote v2 snapshot link -> opens read-only Univer historical snapshot with approval banner.
 */

test("ADR 0117: Scoped goal policy, shared Decision Identity, advisor mismatch, watch trigger, Sites/Docs/Slides reports & viewer historical snapshot", async ({ browser }) => {
  test.setTimeout(180_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace, katherine] = accounts;
  let createdGoalId: string | undefined;

  try {
    await Promise.all([hedy, ada, grace, katherine].map((p) => p.setViewportSize({ width: 1440, height: 900 })));
    await Promise.all([hedy, ada, grace, katherine].map((p) => workIn(p, "default")));

    // Ensure a clean starting slate if a previous interrupted run left active goals in the shared accounts DB.
    const existingActive = await call<{ goals: DecisionGoalRecord[] }>(ada, "decisions.goal.list", { state: "active" });
    for (const g of existingActive.goals) {
      await call(ada, "decisions.goal.archive", { goalId: g.id, note: "Cleanup prior test run" }).catch(() => undefined);
    }

    const who = async (p: typeof ada) => {
      const s = (await (await p.request.get(api("session"))).json()) as {
        modelsConfigured?: boolean;
        principal: { user: { id: string; name: string }; workspace: { id: string } };
      };
      return { id: s.principal.user.id, name: s.principal.user.name, workspace: s.principal.workspace.id, modelsConfigured: Boolean(s.modelsConfigured) };
    };

    const [adaInfo, graceInfo, katherineInfo] = await Promise.all([who(ada), who(grace), who(katherine)]);
    const stamp = Date.now();

    // -----------------------------------------------------------------------
    // 1. Admin configures scoped Goal Initiation Policy (only Ada allowed)
    // -----------------------------------------------------------------------
    const policyBefore = await call<{ policy: { version: number; mode: string } }>(
      hedy,
      "authorization.goal.policy.get",
      {},
    );
    await call(hedy, "authorization.goal.policy.set", {
      mode: "scoped",
      groupIds: [],
      departmentIds: [],
      userIds: [adaInfo.id],
      expectedVersion: policyBefore.policy.version,
    });

    // Verify Grace has ZERO decision identity and sees ZERO decision buttons in Chat & Decisions.
    const graceIdentityBefore = await call<DecisionIdentitySnapshot>(grace, "decisions.identity.me", {});
    expect(graceIdentityBefore.initiationPolicyMode).toBe("scoped");
    expect(graceIdentityBefore.canInitiateGoal).toBe(false);
    expect(graceIdentityBefore.hasActiveCollectorIdentity).toBe(false);

    const room = await call<{ id: string }>(ada, "chat.conversation.create", {
      kind: "space",
      name: `Acme Deal Desk ${stamp}`,
      people: [adaInfo.id, graceInfo.id, katherineInfo.id],
    });
    const chatMsg = await call<{ id: string }>(ada, "chat.message.send", {
      conversation: room.id,
      text: `Discussion note ${stamp}: customer asked for 15% discount on Q4 quote.`,
    });

    // A scoped initiator can start from Chat before collecting for any goal.
    await visit(ada, `#/chat/c/${room.id}`);
    const ownerMessage = ada.getByRole("log", { name: "Messages" }).locator(`[id="message-${chatMsg.id}"]`);
    await ownerMessage.locator("[data-message-content]").hover();
    await ownerMessage.getByRole("button", { name: "More options" }).click();
    await expect(ownerMessage.getByTestId("chat-make-decision")).toBeVisible();
    await expect(ownerMessage.getByTestId("chat-use-as-evidence")).toHaveCount(0);
    await expect(ownerMessage.getByTestId("chat-propose-for-decision")).toHaveCount(0);
    await ada.keyboard.press("Escape");

    await visit(grace, `#/chat/c/${room.id}`);
    const graceMsg = grace.getByRole("log", { name: "Messages" }).locator(`[id="message-${chatMsg.id}"]`);
    await expect(graceMsg).toBeVisible();
    await graceMsg.locator("[data-message-content]").hover();
    await graceMsg.getByRole("button", { name: "More options" }).click();
    await expect(graceMsg.getByTestId("chat-use-as-evidence")).toHaveCount(0);
    await expect(graceMsg.getByTestId("chat-make-decision")).toHaveCount(0);
    await expect(grace.getByTestId("shell-goal-indicator")).toHaveCount(0);

    await visit(grace, "#/decisions");
    await expect(grace.getByTestId("set-decision-goal-btn")).toHaveCount(0);

    // -----------------------------------------------------------------------
    // 2. Dual-gate check (zero models configured): attending availability is false
    // -----------------------------------------------------------------------
    if (!adaInfo.modelsConfigured) {
      const avail = await call<{ available: boolean; modelConfigured: boolean }>(
        ada,
        "meet.attendee.agent.availability",
        {},
      );
      expect(avail.available).toBe(false);
      expect(avail.modelConfigured).toBe(false);

      const failRes = await ada.request.post(api("capabilities/meet.call.answer.agent"), {
        data: { call: "nonexistent-call" },
      });
      expect(failRes.status()).toBe(503);
    }

    // -----------------------------------------------------------------------
    // 3. Create Acme Quote Sheet (v1 -> v2), share viewer access to Dan
    // -----------------------------------------------------------------------
    const quoteSheet = await call<{ id: string; name: string }>(ada, "office.document.create", {
      kind: "sheet",
      name: `Acme Q4 Quote ${stamp}`,
      rows: [
        ["Item", "List Price", "Discount", "Net Total"],
        ["Enterprise Suite", 100000, "10%", 90000],
      ],
    });
    await call(ada, "drive.access.grant", {
      id: quoteSheet.id,
      subject: { kind: "user", id: graceInfo.id },
      role: "editor",
    });
    await call(ada, "drive.access.grant", {
      id: quoteSheet.id,
      subject: { kind: "user", id: katherineInfo.id },
      role: "viewer",
    });

    // Update sheet to v2 (12% discount) and record a named version snapshot via Drive approval lock.
    await call(ada, "office.sheet.write", {
      id: quoteSheet.id,
      cell: "A1",
      rows: [
        ["Item", "List Price", "Discount", "Net Total"],
        ["Enterprise Suite", 100000, "12%", 88000],
      ],
    });
    const currentVer = await call<{ versionNumber?: number; nativeRevision?: number; contentRevision: string }>(
      ada,
      "office.version.current",
      { id: quoteSheet.id },
    );
    const pinnedRevision = currentVer.versionNumber ? `v${currentVer.versionNumber}` : currentVer.contentRevision;

    // -----------------------------------------------------------------------
    // 4. Ada creates Decision Goal -> live DecisionIdentity propagates by role
    // -----------------------------------------------------------------------
    const goal = await call<DecisionGoalRecord>(ada, "decisions.goal.create", {
      title: `Approve Q4 Acme Quote ${stamp}`,
      summary: "Finalize Q4 discount approval and lock quote v2.",
      participants: [
        { userId: graceInfo.id, role: "decider" },
        { userId: katherineInfo.id, role: "observer" },
      ],
      bindings: [
        {
          resource: { workspace: adaInfo.workspace, type: "drive.file", id: quoteSheet.id },
          bindingRole: "primary_artifact",
          title: quoteSheet.name,
          pinnedRevision,
          ...(currentVer.nativeRevision !== undefined ? { pinnedNativeRevision: currentVer.nativeRevision } : {}),
        },
      ],
      primaryDecisionQuestion: `Approve Acme Q4 Quote ${stamp} at 12% discount?`,
    });
    createdGoalId = goal.id;
    expect(goal.primaryDecisionId).toBeTruthy();

    // Verify Grace (decider) gains collector identity while Katherine (observer) does NOT!
    const [graceIdSnap, katherineIdSnap] = await Promise.all([
      call<DecisionIdentitySnapshot>(grace, "decisions.identity.me", {}),
      call<DecisionIdentitySnapshot>(katherine, "decisions.identity.me", {}),
    ]);
    expect(graceIdSnap.hasActiveCollectorIdentity).toBe(true);
    expect(katherineIdSnap.hasActiveCollectorIdentity).toBe(false);
    expect(katherineIdSnap.activeGoals.some((g) => g.id === goal.id && g.myRole === "observer")).toBe(true);

    // Grace sees calm Shell indicator & Chat "Use as evidence…" button; Katherine still sees NO Chat collector button!
    await visit(grace, `#/chat/c/${room.id}`);
    await expect(grace.getByTestId("shell-goal-indicator")).toBeVisible();
    const graceMsgAfter = grace.getByRole("log", { name: "Messages" }).locator(`[id="message-${chatMsg.id}"]`);
    await graceMsgAfter.locator("[data-message-content]").hover();
    await graceMsgAfter.getByRole("button", { name: "More options" }).click();
    await expect(graceMsgAfter.getByTestId("chat-use-as-evidence")).toBeVisible();
    await expect(graceMsgAfter.getByTestId("chat-make-decision")).toBeVisible();
    await expect(graceMsgAfter.getByTestId("chat-propose-for-decision")).toHaveCount(0);
    await test.info().attach("round2-decider", { body: await grace.screenshot({ animations: "disabled" }), contentType: "image/png" });

    await visit(katherine, `#/chat/c/${room.id}`);
    const katherineMsg = katherine.getByRole("log", { name: "Messages" }).locator(`[id="message-${chatMsg.id}"]`);
    await katherineMsg.locator("[data-message-content]").hover();
    await katherineMsg.getByRole("button", { name: "More options" }).click();
    await expect(katherineMsg.getByTestId("chat-use-as-evidence")).toHaveCount(0);
    await expect(katherineMsg.getByTestId("chat-make-decision")).toHaveCount(0);
    await test.info().attach("round2-observer", { body: await katherine.screenshot({ animations: "disabled" }), contentType: "image/png" });

    // -----------------------------------------------------------------------
    // 5. Add 12% option + 15% chat evidence -> Advisor detects mismatch!
    // -----------------------------------------------------------------------
    const decisionId = goal.primaryDecisionId!;
    const opt = await call<{ option: { id: string } }>(ada, "decisions.option.add", {
      decisionId,
      title: "Approve 12% discount ($88,000)",
      summary: "Standard enterprise Q4 tier at 12% discount.",
    });
    await call(ada, "decisions.evidence.add", {
      decisionId,
      kind: "fact",
      summary: "Call transcript noted customer initially asked for 15% discount ($85,000).",
      anchor: {
        resource: { workspace: adaInfo.workspace, type: "chat.message", id: chatMsg.id },
        anchor: {
          kind: "message",
          conversation: room.id,
          quote: { exact: `Discussion note ${stamp}: customer asked for 15% discount on Q4 quote.` },
        },
      },
    });

    const advisorRes = await call<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[] }>(
      ada,
      "decisions.goal.advisor.run",
      { goalId: goal.id },
    );
    expect(advisorRes.findings.some((f) => f.kind === "consistency_mismatch")).toBe(true);

    // -----------------------------------------------------------------------
    // 6. Grace decides + approves & locks Quote v2; post-approval edit to v3 triggers Watch!
    // -----------------------------------------------------------------------
    await call(ada, "decisions.decision.update", { id: decisionId, state: "ready" });
    await call(grace, "decisions.decide", {
      decisionId,
      optionId: opt.option.id,
      rationale: "Approved 12% discount ($88,000) per Q4 enterprise floor.",
    });

    const approval = await call<{ id: string }>(ada, "drive.approval.request", {
      fileId: quoteSheet.id,
      approvers: [{ kind: "user", userId: graceInfo.id }],
      message: "Sign off Q4 Acme Quote v2 (12% discount)",
    });
    await call(grace, "drive.approval.decide", {
      id: approval.id,
      decision: "approved",
      comment: "Approved 12% tier on v2.",
    });

    const approvedVer = await call<{ versionNumber?: number; nativeRevision?: number; contentRevision: string }>(
      ada,
      "office.version.current",
      { id: quoteSheet.id },
    );
    await call(ada, "decisions.goal.bind", {
      goalId: goal.id,
      resource: { workspace: adaInfo.workspace, type: "drive.file", id: quoteSheet.id },
      bindingRole: "primary_artifact",
      title: quoteSheet.name,
      ...(approvedVer.versionNumber ? { pinnedRevision: `v${approvedVer.versionNumber}` } : {}),
      ...(approvedVer.nativeRevision !== undefined ? { pinnedNativeRevision: approvedVer.nativeRevision } : {}),
    });

    const watch = await call<GoalWatch>(ada, "decisions.goal.watch.create", {
      goalId: goal.id,
      decisionId,
      kind: "file_change",
      target: { fileId: quoteSheet.id },
      conditionSummary: "Re-review if Acme Q4 Quote is unlocked or modified after approval.",
    });
    expect(watch.status).toBe("watching");

    // Unlock and edit Quote Sheet to v3 (18% discount) -> trips watch automatically!
    await call(ada, "drive.file.unlock", {
      id: quoteSheet.id,
      reason: "Testing post-approval drift watch",
    });
    await call(ada, "office.sheet.write", {
      id: quoteSheet.id,
      cell: "A1",
      rows: [
        ["Item", "List Price", "Discount", "Net Total"],
        ["Enterprise Suite", 100000, "18%", 82000],
      ],
    });

    const watchesAfter = await call<{ watches: GoalWatch[] }>(ada, "decisions.goal.watch.list", {
      goalId: goal.id,
    });
    const triggered = watchesAfter.watches.find((w) => w.id === watch.id);
    expect(triggered?.status).toBe("triggered");
    expect(triggered?.linkedReviewId).toBeTruthy();

    // -----------------------------------------------------------------------
    // 7. Archive Goal & generate Smart Doc, Slides, and Briefing Site on Dashboard
    // -----------------------------------------------------------------------
    await visit(ada, `#/decisions/goals/${goal.id}`);
    await expect(ada.getByTestId("goal-dashboard")).toBeVisible();
    await expect(ada.getByTestId("goal-advisor-section")).toContainText(/terms mismatch|discussion terms differ/i);

    await call(ada, "decisions.goal.archive", {
      goalId: goal.id,
      note: "Q4 Acme Quote cycle completed with post-approval review tracked.",
    });

    const docReport = await call<GoalReportArtifact>(ada, "decisions.goal.report.generate", {
      goalId: goal.id,
      format: "smartdoc",
      title: `Acme Quote Executive Memo ${stamp}`,
      audience: "Executive Committee",
    });
    const slideReport = await call<GoalReportArtifact>(ada, "decisions.goal.report.generate", {
      goalId: goal.id,
      format: "slide",
      title: `Acme Quote Deck ${stamp}`,
    });
    const siteReport = await call<GoalReportArtifact>(ada, "decisions.goal.report.generate", {
      goalId: goal.id,
      format: "site",
      title: `Acme Quote Briefing Site ${stamp}`,
      companionReportIds: [docReport.id, slideReport.id],
    });

    expect(docReport.evidenceRefs.length).toBeGreaterThanOrEqual(1);
    expect(siteReport.companionReportIds).toEqual(expect.arrayContaining([docReport.id, slideReport.id]));

    // Share generated Smart Doc with Katherine (read-only viewer!) so she can verify the Decision Chain & historical Quote v2 snapshot.
    await call(ada, "drive.access.grant", {
      id: docReport.resource.id,
      subject: { kind: "user", id: katherineInfo.id },
      role: "viewer",
    });

    // -----------------------------------------------------------------------
    // 8. Katherine (read-only viewer) opens Smart Doc report -> Attached Decision Chain ->
    //    clicks [E1] Quote v2 historical link -> read-only Univer historical snapshot!
    // -----------------------------------------------------------------------
    await visit(katherine, `#/file/${docReport.resource.id}`);
    const chainToggle = katherine.getByTestId("editor-attached-chain-toggle");
    await expect(chainToggle).toBeVisible({ timeout: 20_000 });
    await chainToggle.click();
    const firstEvidenceLink = katherine.getByTestId("report-chain-ref-E1");
    await expect(firstEvidenceLink).toBeVisible();
    await firstEvidenceLink.click();

    await expect(katherine.getByTestId("historical-snapshot-viewer")).toBeVisible({ timeout: 20_000 });
    await expect(katherine.getByTestId("historical-snapshot-banner")).toBeVisible();
  } finally {
    if (createdGoalId) {
      await call(ada, "decisions.goal.archive", { goalId: createdGoalId, note: "Test teardown" }).catch(() => undefined);
    }
    // Restore default policy (`everyone`) before closing so shared workspace state stays clean.
    const latest = await call<{ policy: { version: number } }>(hedy, "authorization.goal.policy.get", {}).catch(() => undefined);
    if (latest) {
      await call(hedy, "authorization.goal.policy.set", {
        mode: "everyone",
        groupIds: [],
        departmentIds: [],
        userIds: [],
        expectedVersion: latest.policy.version,
      }).catch(() => undefined);
    }
    await closeAccounts(accounts);
  }
});
