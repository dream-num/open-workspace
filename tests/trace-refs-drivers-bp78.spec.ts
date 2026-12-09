import { expect, test, type Page } from "@playwright/test";
import { outsideRecordAnchorHref } from "../modules/automation/client/knowledge-navigation";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP78 — Unified Distributed Trace Timeline (Y.1), Payload-Free ExternalRecordReference &
 * Final `outsideRecord` PassageAnchor Navigation (Y.4 / Z.17 E.9), and Declared Process Drivers &
 * Handover Points (Y.5; XSY-BP-001, XSY-BP-004, XSY-BP-005, XSY-BP-AT-01, XSY-BP-AT-05).
 *
 * Exercises the GM3 Flows UI in real Chrome in 100% model-free mode (Part P.3):
 *   1. Opens Unified Trace Timeline (`#/flows/traces?correlation=...`) displaying W3C `traceparent`,
 *      separated Y.2 stage-time badges (`Model`, `Outside call`, `Waiting: person`),
 *      Y.5 Declared Driver handover card ("Driven by SAP ERP (handover reported once, no workspace retries)"),
 *      and clickable `outsideRecord` ExternalRecordReference chip ("Proposal Approved — status as of ..., from Acme CRM").
 *   2. Clicks the `outsideRecord` anchor link (`outsideRecordAnchorHref`), landing on
 *      `#/flows/external-ref?connection=...&record=...&field=discount_pct&anchor=1`, verifying
 *      `data-anchor-focused="true"`, highlighted field `discount_pct`, "status as of" label,
 *      no-copy notice, safe https:// link, and manual status refresh without a model.
 *   3. Unauthorized member (`grace`) opening the exact same `outsideRecord` anchor URL sees the
 *      restricted/unavailable card with `data-anchor-focused="false"` and zero leaked record metadata.
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => {
  test.setTimeout(60_000);
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
});
test.afterAll(async () => {
  await closeAccounts(accounts ?? []);
});

test("BP78: Unified Trace Timeline (traceparent + stage badges + outside driver card), outsideRecord anchor click-to-focus, and live-rights denial (model-free)", async () => {
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  await ada.setViewportSize({ width: 1440, height: 900 });
  await grace.setViewportSize({ width: 1440, height: 900 });
  await workIn(hedy, "default");
  await workIn(ada, "default");
  await workIn(grace, "default");

  const adaSession = (await (await ada.request.get(api("session"))).json()) as {
    modelsConfigured?: boolean;
    principal: { user: { id: string } };
  };
  expect(adaSession.modelsConfigured).toBe(false);
  const adaId = adaSession.principal.user.id;

  // 1. Register an outside CRM connection restricted strictly to Ada (Grace has NO access!).
  const createdConn = await call<{ id: string }>(hedy, "automation.admin.connection.create", {
    name: `Acme CRM ${stamp}`,
    address: "http://127.0.0.1:41234",
    proof: { kind: "signed" },
    operations: [
      { name: "opportunity.get", method: "GET", path: "/opportunities" },
      { name: "proposal.write", method: "POST", path: "/proposals" },
    ],
    users: { everyone: false, people: [adaId], groups: [] },
    data: { kinds: ["input", "outside"] },
    approval: { firstUse: false },
  });
  const crmConnId = createdConn.id;

  // 2. Create a decision owned by Ada (Grace is NOT a participant) and a correlated trace across
  //    separated Y.2 stages, an outside-system declared driver (SAP ERP), and an ExternalRecordReference!
  const correlationId = `corr-bp78-e2e-${stamp}`;
  const decision = await call<{ id: string }>(ada, "decisions.decision.create", {
    question: `Approve Q4 ERP purchase terms ${stamp}?`,
    ownerId: adaId,
    deciderIds: [adaId],
  });

  // Declare ERP-driven outside_system process driver and report completion strictly once (as decision owner Ada)!
  const declared = await call<{ id: string }>(ada, "automation.driver.declare", {
    targetKind: "decision_action",
    targetId: `${decision.id}:erp-purchase`,
    driverKind: "outside_system",
    driverSystemName: "SAP ERP",
    connectionId: crmConnId,
    startHandover: { kind: "webhook", name: "erp.purchase.requested" },
    endHandover: { kind: "cloudevent", name: "erp.purchase.handoverCompleted", eventType: "automation.driver.handoverCompleted" },
  });

  const reported = await call<{ reported: boolean; traceparent: string }>(ada, "automation.driver.reportHandover", {
    id: declared.id,
    correlationId,
    decisionId: decision.id,
    receipt: { documentId: `doc-${stamp}`, decisionId: decision.id },
  });
  expect(reported.reported).toBe(true);
  expect(reported.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

  // Record separated Y.2 stage durations on the same correlationId (model_processing, outside_call, waiting_for_person)
  const t0 = stamp - 10_000;
  await call(ada, "automation.stages.record", {
    correlationId,
    decisionId: decision.id,
    stepKey: "draft-proposal",
    stageTimeClass: "model_processing",
    durationMs: 1_800,
    startedAt: t0,
    endedAt: t0 + 1_800,
  });
  await call(ada, "automation.stages.record", {
    correlationId,
    decisionId: decision.id,
    stepKey: "crm-read-write",
    stageTimeClass: "outside_call",
    connectionId: crmConnId,
    durationMs: 650,
    startedAt: t0 + 1_800,
    endedAt: t0 + 2_450,
  });
  await call(ada, "automation.stages.record", {
    correlationId,
    decisionId: decision.id,
    stepKey: "owner-review",
    stageTimeClass: "waiting_for_person",
    durationMs: 4_500,
    startedAt: t0 + 2_450,
    endedAt: t0 + 6_950,
  });

  // Record payload-free ExternalRecordReference (`outsideRecord` anchor target)
  const recordId = `OPP-${stamp}`;
  const secretLabel = `Acme Q4 Confidential Renewal ${stamp}`;
  await call(ada, "automation.externalRef.upsert", {
    connectionId: crmConnId,
    systemName: "Acme CRM",
    recordType: "opportunity",
    recordId,
    displayLabel: secretLabel,
    field: "discount_pct",
    href: `https://crm.example.com/opportunities/${recordId}`,
    lastSeenStatus: "Proposal Approved",
    lastSeenAt: "2026-12-09T09:30:00.000Z",
    decisionId: decision.id,
    correlationId,
  });

  // 3. Open Unified Trace Timeline as Ada and verify traceparent, stage badges, driver card, and external ref chip!
  await visit(ada, `#/flows/traces?correlation=${encodeURIComponent(correlationId)}`);

  const timeline = ada.getByTestId("unified-trace-timeline");
  await expect(timeline).toBeVisible();
  await expect(timeline.getByTestId("trace-traceparent-badge")).toHaveText(reported.traceparent);
  await expect(timeline.getByTestId("trace-stage-badge-model_processing")).toBeVisible();
  await expect(timeline.getByTestId("trace-stage-badge-outside_call")).toBeVisible();
  await expect(timeline.getByTestId("trace-stage-badge-waiting_for_person")).toBeVisible();

  const driverCard = timeline.getByTestId("driver-handover-card");
  await expect(driverCard).toBeVisible();
  await expect(driverCard.getByTestId("driver-ownership-badge")).toContainText("Driven by SAP ERP");
  await expect(driverCard.getByTestId("driver-handover-state")).toContainText("Handover reported once");

  const refLink = timeline.getByTestId("trace-external-ref-link").first();
  await expect(refLink).toBeVisible();
  await expect(refLink).toContainText(secretLabel);
  await expect(refLink).toContainText("Proposal Approved — status as of 2026-12-09T09:30:00.000Z, from Acme CRM");

  // Verify the link's href matches canonical `outsideRecordAnchorHref`
  const expectedHref = outsideRecordAnchorHref({
    kind: "outsideRecord",
    connectionId: crmConnId,
    recordId,
    field: "discount_pct",
  });
  await expect(refLink).toHaveAttribute("href", expectedHref);

  // 4. Click the `outsideRecord` anchor link and verify deep-link landing + highlight!
  await refLink.click();

  const detail = ada.getByTestId("outside-record-detail");
  await expect(detail).toBeVisible();
  await expect(detail).toHaveAttribute("data-anchor-focused", "true");
  await expect(detail.getByTestId("outside-record-anchor-banner")).toHaveAttribute("data-anchor-focused", "true");
  await expect(detail.getByTestId("outside-record-highlighted-field")).toHaveAttribute("data-anchor-field", "discount_pct");
  await expect(detail.getByTestId("outside-record-status-as-of")).toContainText("Proposal Approved — status as of 2026-12-09T09:30:00.000Z, from Acme CRM");
  await expect(detail.getByTestId("outside-record-no-copy-note")).toContainText("never a copy of remote record payloads");
  await expect(detail.getByTestId("outside-record-external-link")).toHaveAttribute("href", `https://crm.example.com/opportunities/${recordId}`);

  // Update observed status manually (100% model-free)
  await detail.locator("input").fill("Closed Won in CRM");
  await detail.getByRole("button", { name: "Update status" }).click();
  await expect(detail.getByTestId("outside-record-status-as-of")).toContainText("Closed Won in CRM — status as of");

  // 5. Unauthorized member (`grace`) visiting the exact `outsideRecordAnchorHref` is denied fail-closed!
  await visit(grace, expectedHref);
  const graceDetail = grace.getByTestId("outside-record-detail");
  await expect(graceDetail).toBeVisible();
  await expect(graceDetail).toHaveAttribute("data-anchor-focused", "false");
  await expect(graceDetail.getByTestId("outside-record-unavailable")).toBeVisible();
  await expect(graceDetail).not.toContainText(secretLabel);
  await expect(graceDetail).not.toContainText("Closed Won in CRM");
});
