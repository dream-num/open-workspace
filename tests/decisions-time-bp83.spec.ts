import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP83-Lite Chrome E2E (`DEC-BP-060`, `DEC-BP-062`, `DEC-BP-AT-21`, `DEC-BP-AT-22`):
 * Verifies the lightweight `DecisionTimeBar` on the Decision detail header:
 *   1. Option closing earlier than decision deadline displays effective closing badge with option title.
 *   2. Compact Edit Time popover sets Deadline, Effective From, Effective Until, and Supersedes.
 *   3. Validity chip renders `"In force: ..."` range, linked to-do renders in Tasks pill,
 *      and deciding a superseding decision displays clickable `"Superseded by ..."` link on the prior decision.
 */

test("BP83-Lite: DecisionTimeBar deadline/option-close badge, validity window popover, linked tasks & superseded link", async ({ browser }) => {
  test.setTimeout(90_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = accounts;

  try {
    const stamp = Date.now();
    await ada.setViewportSize({ width: 1440, height: 900 });
    await grace.setViewportSize({ width: 1440, height: 900 });
    await workIn(ada, "default");
    await workIn(grace, "default");

    const adaSession = (await (await ada.request.get(api("session"))).json()) as {
      principal: { user: { id: string } };
    };
    const graceSession = (await (await grace.request.get(api("session"))).json()) as {
      principal: { user: { id: string } };
    };
    const adaId = adaSession.principal.user.id;
    const graceId = graceSession.principal.user.id;

    // 1. Seed Q1 prior decision (decided) + Q2 decision with an earlier-closing quote option + linked todo.
    const q1 = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
      question: `Q1 reseller X discount ${stamp}`,
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "until_date",
      options: [{ title: "12% Q1 tier", summary: "Q1 discount tier" }],
    });
    await call(ada, "decisions.decide", {
      decisionId: q1.id,
      optionId: q1.options[0]!.id,
      optionVersion: 1,
      rationale: "Approved Q1 reseller X tier.",
      scope: "until_date",
    });

    const q2 = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
      question: `Q2 reseller X discount ${stamp}`,
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "until_date",
      options: [
        {
          title: "Vendor quote A",
          summary: "Early-closing promotional quote.",
          closesAt: "2026-12-11T17:00:00.000Z",
        },
      ],
    });

    const todo = await call<{ id: string }>(ada, "todos.item.create", {
      title: `Configure Q2 tier in ERP ${stamp}`,
      due: "2026-12-15",
    });
    await call(ada, "decisions.time.linkTask", {
      decisionId: q2.id,
      taskId: todo.id,
    });

    // 2. Open Q2 in Chrome and set Deadline (after quote close), Effective From/Until, and Supersedes Q1 via popover!
    await visit(ada, `#/decisions/${encodeURIComponent(q2.id)}`);
    await expect(ada.getByTestId("decision-detail")).toBeVisible();
    await expect(ada.getByTestId("decision-time-bar")).toBeVisible();

    await ada.getByTestId("decision-time-edit-btn").click();
    await expect(ada.getByTestId("decision-time-edit-popover")).toBeVisible();

    await ada.getByTestId("decision-time-input-deadline").fill("2026-12-16");
    await ada.getByTestId("decision-time-input-effective-from").fill("2026-12-01");
    await ada.getByTestId("decision-time-input-effective-until").fill("2027-03-31");
    await ada.getByTestId("decision-time-input-supersedes").fill(q1.id);
    await ada.getByTestId("decision-time-save-btn").click();

    await expect(ada.getByTestId("decision-time-edit-popover")).toBeHidden();

    // Verify effective deadline chip resolves to the earlier option closing date & displays option title!
    const deadlineChip = ada.getByTestId("decision-time-deadline-chip");
    await expect(deadlineChip).toBeVisible();
    await expect(deadlineChip).toHaveAttribute("data-source", "option");
    await expect(deadlineChip).toContainText("Vendor quote A");

    // Verify validity window chip & supersedes link & linked tasks pill!
    await expect(ada.getByTestId("decision-time-validity-chip")).toBeVisible();
    await expect(ada.getByTestId("decision-time-supersedes-link")).toContainText(`Q1 reseller X discount ${stamp}`);

    const tasksPill = ada.getByTestId("decision-time-tasks-pill");
    await expect(tasksPill).toBeVisible();
    await expect(tasksPill).toContainText("0/1");
    await tasksPill.click();
    await expect(ada.getByTestId("decision-time-tasks-popover")).toContainText(`Configure Q2 tier in ERP ${stamp}`);

    // 3. Decide Q2 -> navigate to Q1 -> verify clickable "Superseded by Q2..." link!
    await call(ada, "decisions.decide", {
      decisionId: q2.id,
      optionId: q2.options[0]!.id,
      optionVersion: 1,
      rationale: "Approved Q2 tier superseding Q1.",
      scope: "until_date",
    });

    await visit(ada, `#/decisions/${encodeURIComponent(q1.id)}`);
    await expect(ada.getByTestId("decision-detail")).toBeVisible();
    const supersededLink = ada.getByTestId("decision-time-superseded-link");
    await expect(supersededLink).toBeVisible();
    await expect(supersededLink).toContainText(`Q2 reseller X discount ${stamp}`);

    // Click the "Superseded by" link and verify navigation lands on Q2!
    await supersededLink.click();
    await expect(ada.locator("h1")).toContainText(`Q2 reseller X discount ${stamp}`);

    // 4. Grace (read-only informed viewer) opens Q2 -> Ada's private todo renders as non-link "Restricted task"!
    await visit(grace, `#/decisions/${encodeURIComponent(q2.id)}`);
    await expect(grace.getByTestId("decision-detail")).toBeVisible();
    await expect(grace.getByTestId("decision-time-edit-btn")).toBeHidden();
    const graceTasksPill = grace.getByTestId("decision-time-tasks-pill");
    await expect(graceTasksPill).toBeVisible();
    await graceTasksPill.click();
    const restrictedTask = grace.getByTestId(`decision-time-task-restricted-${todo.id}`);
    await expect(restrictedTask).toBeVisible();
    await expect(restrictedTask).toContainText("Restricted task");
    await expect(grace.getByTestId("decision-time-tasks-popover")).not.toContainText(`Configure Q2 tier in ERP ${stamp}`);
  } finally {
    await closeAccounts(accounts);
  }
});
