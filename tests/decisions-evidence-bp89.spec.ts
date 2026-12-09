import { expect, test, type Page } from "@playwright/test";
import { decisionAnchorHref } from "../modules/decisions/client/knowledge-navigation";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP89 — Decision Evidence, PROV-O Lineage, Option Versions, Restricted Redaction, & `decision` Anchors
 * (Z.17 E.1–E.4, E.9, E.11, E.14, E.16; DEC-AT-101, DEC-AT-108, DEC-AT-109).
 *
 * Exercises the Decisions Evidence UI in real Chrome in model-free mode:
 *   1. Discount story: agent recommends 80% v1, sales lead adds stated proposal evidence and updates to 85% v2,
 *      records manager comment + minutes restatement ("Same source" collapsible group, 1 independent confirmation),
 *      decides on v2 -> "Modified, then adopted (v1 -> v2)" badge shown on option!
 *   2. Manual "Add evidence" form works end-to-end with zero model configured.
 *   3. "Explain lineage" drawer opens and displays root origin, independent count = 1, lineage chain, and restatements.
 *   4. Author one-click Confirm & Reject on inferred positions (both in Evidence panel and "My inferred positions" tab).
 *   5. Restricted source redaction: member without quote sheet access sees "Restricted source" stub and ZERO secret quote text.
 *   6. `decisionAnchorHref` click-to-focus navigation opens the decision, expands option history, focuses the exact
 *      option version (`data-anchor-focused="true"`), and renders the anchor banner!
 */

const form = (values: Record<string, string>) => ({
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  data: new URLSearchParams(values).toString(),
});
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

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

async function connectOutsideAgent(page: Page, name: string, workspace: string): Promise<string> {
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
  return tokens.access_token;
}

test("BP89: Evidence panel, Same source grouping, Explain lineage, Confirm/Reject inferred positions, Restricted source redaction, and decision anchor click-to-focus", async ({ browser }) => {
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  await ada.setViewportSize({ width: 1440, height: 900 });
  await grace.setViewportSize({ width: 1440, height: 900 });
  await workIn(hedy, "default");
  await workIn(ada, "default");
  await workIn(grace, "default");
  // BP93: Enable `decisions.governance` (default OFF) before testing PROV-O Explain lineage, Same source & My inferred positions UI.
  await call(hedy, "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
  await ada.reload({ waitUntil: "networkidle" });
  await grace.reload({ waitUntil: "networkidle" });

  const adaSession = (await (await ada.request.get(api("session"))).json()) as {
    modelsConfigured?: boolean;
    principal: { user: { id: string } };
  };
  const graceSession = (await (await grace.request.get(api("session"))).json()) as {
    principal: { user: { id: string } };
  };
  const adaId = adaSession.principal.user.id;
  const graceId = graceSession.principal.user.id;
  expect(adaSession.modelsConfigured).toBe(false);

  // 1. Create a private quote sheet owned ONLY by Ada (Grace does NOT have read permission on it!)
  const quoteSheet = await call<{ id: string }>(ada, "office.document.create", {
    kind: "sheet",
    name: `Quote Sheet ${stamp}`,
    rows: [["Customer", "Price"], ["Acme", "85%"]],
  });

  // 2. Create discount decision where Ada is owner/decider and Grace is informed (can read decision, NOT quote sheet!)
  const decisionQuestion = `Approve Acme Q4 discount ${stamp}?`;
  const createdDec = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
    question: decisionQuestion,
    ownerId: adaId,
    deciderIds: [adaId],
    informedIds: [graceId],
    scope: "this_case_only",
    options: [{ title: "Acme renewal tier", summary: "80% list price (v1)" }],
  });
  const optionId = createdDec.options[0].id;

  // 3. Outside agent recommends v1 (80%) and injects 2 inferred positions attributed to Ada (testing Confirm + Reject)
  const agentToken = await connectOutsideAgent(ada, `EvidenceBot ${stamp}`, "default");
  const agentCtx = await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${agentToken}` } });
  const agentReq = agentCtx.request;
  try {
    const recResp = await agentReq.post(api("capabilities/decisions.recommend"), {
      data: {
        decisionId: createdDec.id,
        optionId,
        optionVersion: 1,
        confidence: 0.81,
        briefSummary: "80% tier keeps standard margin.",
      },
    });
    expect(recResp.ok(), await recResp.text()).toBe(true);

    // Update option to v2 (85%)
    await call(ada, "decisions.option.update", {
      decisionId: createdDec.id,
      optionId,
      summary: "85% list price, this order only, full year paid in advance (v2)",
    });

    // Attach Ada's stated comment evidence on the private quote sheet (secret text MUST be redacted for Grace!)
    const secretQuote = `85% is fine, this order only, with a full year paid in advance (${stamp})`;
    const commentEv = await call<{ id: string }>(ada, "decisions.evidence.add", {
      decisionId: createdDec.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: {
          kind: "comment",
          subUnitId: "sheet-1",
          threadId: "th-secret",
          commentId: "cm-secret",
          quote: { exact: secretQuote },
        },
        revision: "rev-1",
      },
      conditions: ["This order only", "Full year paid in advance"],
      scope: "this_case_only",
      summary: "Manager agreed on quote sheet cell A1.",
    });

    // Attach minutes restatement derived from commentEv (grouped as "Same source" -> counted ONCE!)
    await call(ada, "decisions.evidence.add", {
      decisionId: createdDec.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: createdDec.id },
        anchor: { kind: "decision", decisionId: createdDec.id, optionId, version: 2 },
      },
      derivedFrom: [commentEv.id],
      summary: "Minutes restatement repeating manager comment.",
    });

    // Agent adds 2 inferred positions about Ada (attempting assertion: "stated" -> server forces "inferred"!)
    const inf1Resp = await agentReq.post(api("capabilities/decisions.evidence.add"), {
      data: {
        decisionId: createdDec.id,
        kind: "position",
        stance: "agree",
        optionId,
        optionVersion: 2,
        authorId: adaId,
        anchor: {
          resource: { workspace: "default", type: "decisions.decision", id: createdDec.id },
          anchor: { kind: "decision", decisionId: createdDec.id, optionId, version: 2 },
        },
        assertion: "stated",
        confidence: 0.76,
        basis: ["Inferred from sales chat recap"],
        summary: `Inferred confirmation to accept ${stamp}`,
      },
    });
    expect(inf1Resp.ok(), await inf1Resp.text()).toBe(true);
    const inferredToConfirm = (await inf1Resp.json()) as { id: string; assertion: string };
    expect(inferredToConfirm.assertion).toBe("inferred");

    const inf2Resp = await agentReq.post(api("capabilities/decisions.evidence.add"), {
      data: {
        decisionId: createdDec.id,
        kind: "position",
        stance: "disagree",
        optionId,
        optionVersion: 2,
        authorId: adaId,
        anchor: {
          resource: { workspace: "default", type: "decisions.decision", id: createdDec.id },
          anchor: { kind: "decision", decisionId: createdDec.id, optionId, version: 2 },
        },
        assertion: "inferred",
        confidence: 0.55,
        basis: ["Emoji reaction interpreted as hesitation"],
        summary: `Inferred disagreement to reject ${stamp}`,
      },
    });
    expect(inf2Resp.ok(), await inf2Resp.text()).toBe(true);
    const inferredToReject = (await inf2Resp.json()) as { id: string };

    // Decide on v2 -> agent's v1 recommendation becomes "Modified, then adopted" (v1 -> v2)!
    await call(ada, "decisions.decide", {
      decisionId: createdDec.id,
      optionId,
      optionVersion: 2,
      rationale: "Approved 85% with full year prepayment.",
      conditions: ["This order only", "Full year paid in advance"],
      scope: "this_case_only",
    });

    // 4. Ada opens the decision via canonical `decisionAnchorHref` targeting option v2!
    const anchorUrl = decisionAnchorHref(
      { kind: "decision", decisionId: createdDec.id, optionId, version: 2 },
      { evidenceId: commentEv.id },
    );
    await visit(ada, anchorUrl);

    // Verify `decision` anchor click-to-focus landed on exact option version v2 + anchor banner!
    const anchorBanner = ada.getByTestId("decision-anchor-banner");
    await expect(anchorBanner).toBeVisible();
    await expect(anchorBanner).toContainText("Acme renewal tier (v2)");

    const focusedVersionRow = ada.getByTestId(`decision-option-version-${optionId}-v2`);
    await expect(focusedVersionRow).toBeVisible();
    await expect(focusedVersionRow).toHaveAttribute("data-anchor-focused", "true");

    // Verify "Modified, then adopted" badge on option!
    const modBadge = ada.getByTestId(`option-modified-adopted-${optionId}`);
    await expect(modBadge).toBeVisible();
    await expect(modBadge).toContainText("Modified, then adopted");
    await expect(modBadge).toContainText("v1 → v2");

    // Verify Evidence panel: "Same source" collapsible grouping & 1 independent confirmation (NOT 2 or 3!)
    const evidencePanel = ada.getByTestId("decision-evidence-panel");
    await expect(evidencePanel).toBeVisible();
    await expect(evidencePanel.getByTestId("evidence-independent-count")).toContainText("1 independent confirmation");
    await expect(evidencePanel.getByTestId("evidence-same-source-badge")).toContainText("Same source");
    await evidencePanel.getByTestId(`evidence-same-source-toggle-${commentEv.id}`).click();
    await expect(evidencePanel).toContainText("Minutes restatement repeating manager comment.");

    // Verify "Explain lineage" modal shows root origin, independent count = 1, and restatement!
    await evidencePanel.getByTestId(`evidence-explain-${commentEv.id}`).click();
    const explainDialog = ada.getByTestId("evidence-explain-dialog");
    await expect(explainDialog).toBeVisible();
    await expect(explainDialog.getByTestId("explain-root-origin")).toHaveText(commentEv.id);
    await expect(explainDialog.getByTestId("explain-independent-count")).toHaveText("1");
    await expect(explainDialog.getByTestId("explain-restatements")).toContainText("Minutes restatement");
    await explainDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(explainDialog).toBeHidden();

    // Verify author one-click Confirm & Reject on inferred positions!
    await expect(evidencePanel.getByTestId(`evidence-assertion-${inferredToConfirm.id}`)).toContainText("Inferred (76%)");
    await evidencePanel.getByTestId(`evidence-confirm-${inferredToConfirm.id}`).click();
    await expect(evidencePanel).toContainText("Inferred evidence confirmed.");
    await expect(evidencePanel.getByTestId("evidence-independent-count")).toContainText("2 independent confirmations");

    // Reject second inferred item from "My inferred positions" nav tab!
    await ada.getByTestId("decisions-my-inferred-tab").click();
    const myInferredSection = ada.getByTestId("decisions-my-inferred-section");
    await expect(myInferredSection).toBeVisible();
    const rejectCard = myInferredSection.getByTestId(`my-inferred-card-${inferredToReject.id}`);
    await expect(rejectCard).toBeVisible();
    await rejectCard.getByTestId(`my-inferred-reject-${inferredToReject.id}`).click();
    await expect(myInferredSection).toContainText("Inferred evidence rejected.");
    await expect(rejectCard).toHaveCount(0);

    // Navigate back to decision and verify manual "Add evidence" works with zero model configured!
    await visit(ada, `#/decisions/${encodeURIComponent(createdDec.id)}`);
    await ada.getByTestId("evidence-add-toggle").click();
    await ada.getByTestId("evidence-add-kind").selectOption("fact");
    await ada.getByTestId("evidence-add-summary").fill(`Manual model-free ERP receipt ${stamp}`);
    await ada.getByTestId("evidence-add-submit").click();
    await expect(ada.getByTestId("decision-evidence-panel")).toContainText(`Manual model-free ERP receipt ${stamp}`);
    await expect(ada.getByTestId("decision-evidence-panel")).toContainText("Rejected");

    // 5. Grace (informed member WITHOUT read access to quote sheet) opens the same decision!
    // Must see "Restricted source" stub and ZERO secret quote text!
    await visit(grace, `#/decisions/${encodeURIComponent(createdDec.id)}`);
    const graceEvidencePanel = grace.getByTestId("decision-evidence-panel");
    await expect(graceEvidencePanel).toBeVisible();
    const redactedStub = graceEvidencePanel.getByTestId(`evidence-item-${commentEv.id}`);
    await expect(redactedStub).toBeVisible();
    await expect(redactedStub).toHaveAttribute("data-redacted", "true");
    await expect(redactedStub).toContainText("Restricted source");
    await expect(redactedStub).toContainText("A cited comment is restricted");
    await expect(grace.locator("body")).not.toContainText(secretQuote);
    await expect(grace.locator("body")).not.toContainText("85% is fine");
  } finally {
    await agentCtx.close();
  }
});
