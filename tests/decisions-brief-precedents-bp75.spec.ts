import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * BP75 — Decision Brief, Drafted/Required Rationale, Precedent Search & E.5 One-Off Scope Labels
 * (Z.4–Z.6, E.5; DEC-BP-030 to 032, DEC-BP-105, DEC-BP-AT-05, DEC-AT-103).
 *
 * Exercises in real Chrome:
 *   1. Model-free Precedent Search (`#/decisions/precedents`): keyword & entity ranking badge,
 *      prominent "One-off: this case only" warning chip & caution notice, explicit watchable
 *      condition chip ("Full year paid in advance"), and recurring one-off exception check!
 *   2. Required rationale (`rationaleRequired: true`): blocks deciding with empty rationale,
 *      hides AI "Draft rationale" button when no model is configured, succeeds when rationale
 *      is entered manually, and preserves bitemporal Rationale History across edits!
 *   3. Model-configured Decision Brief tab (`DEC-BP-AT-05`): generates one-page brief with
 *      W AI-generated badge, X quiet Good/Bad feedback controls (clicking Good), side-by-side
 *      trade-offs table, recommendation with strongest argument against & what would change it,
 *      cited one-off precedent chip, partial outside-workspace banner, and Share-with-recipient-rights
 *      omitting Ada's confidential sheet for Grace with zero leak!
 */

async function turnOnFeature(
  page: Page,
  featureIds: string[],
) {
  const listed = await call<{
    defaults: Array<{ kind: string; model?: object }>;
    features: Array<{ id: string; version: number; uses: Array<{ id: string; kind: string; enabled: boolean }> }>;
  }>(page, "models.feature.list", {});
  const ofKind = (kind: string) => listed.defaults.find((d) => d.kind === kind)?.model;
  for (const feature of listed.features) {
    if (!featureIds.includes(feature.id)) continue;
    const uses = feature.uses.filter((u) => u.enabled);
    if (!uses.length || !uses.every((u) => ofKind(u.kind))) continue;
    await call(page, "models.feature.enable", {
      feature: feature.id,
      expectedVersion: feature.version,
      uses: uses.map((u) => ({ use: u.id, model: ofKind(u.kind) })),
    });
  }
}

async function turnOffFeature(page: Page, featureIds: string[]) {
  const listed = await call<{
    features: Array<{ id: string; version: number; enabled: boolean }>;
  }>(page, "models.feature.list", {});
  for (const feature of listed.features) {
    if (!featureIds.includes(feature.id) || !feature.enabled) continue;
    await call(page, "models.feature.disable", {
      feature: feature.id,
      expectedVersion: feature.version,
    }).catch(() => undefined);
  }
}

test("BP75: Precedent search one-off chips & conditions, required rationale blocking & history, and Decision Brief W/X + share confidentiality", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const stub = await startModelStub();
  let connectionId: string | undefined;

  const [hedy, ada, grace] = accounts;
  try {
    const stamp = Date.now();
    const policyId = `pol-discount-${stamp}`;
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
    const graceSession = (await (await grace.request.get(api("session"))).json()) as {
      principal: { user: { id: string } };
    };
    const adaId = adaSession.principal.user.id;
    const graceId = graceSession.principal.user.id;
    expect(adaSession.modelsConfigured).toBe(false);

    // -------------------------------------------------------------------------
    // 1. Seed 3 one-off discount exceptions (DEC-AT-103) in model-free mode
    // -------------------------------------------------------------------------
    const acmeDec = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
      question: `Acme renewal 85% discount exception ${stamp}?`,
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "this_case_only",
      fields: { policyId },
      options: [{ title: "85% Acme renewal", summary: "Single-order 85% tier" }],
    });
    await call(ada, "decisions.condition.add", {
      decisionId: acmeDec.id,
      optionId: acmeDec.options[0].id,
      optionVersion: 1,
      conditionText: "Full year paid in advance",
      scope: "this_case_only",
      policyId,
    });
    await call(ada, "decisions.decide", {
      decisionId: acmeDec.id,
      optionId: acmeDec.options[0].id,
      optionVersion: 1,
      rationale: "Approved 85% for Acme this order only with annual prepayment.",
      conditions: ["Full year paid in advance"],
      scope: "this_case_only",
    });

    for (const label of ["BetaCorp", "GammaCorp"]) {
      const ex = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
        question: `${label} renewal 85% discount exception ${stamp}?`,
        typeId: "pricing-exception",
        ownerId: adaId,
        deciderIds: [adaId],
        informedIds: [graceId],
        scope: "this_case_only",
        fields: { policyId },
        options: [{ title: `85% ${label}`, summary: "One-off exception" }],
      });
      await call(ada, "decisions.condition.add", {
        decisionId: ex.id,
        conditionText: "Prepayment before delivery",
        scope: "this_case_only",
        policyId,
      });
      await call(ada, "decisions.decide", {
        decisionId: ex.id,
        optionId: ex.options[0].id,
        rationale: `One-off exception for ${label}.`,
        scope: "this_case_only",
      });
    }

    // Visit Decisions -> Precedents tab (100% model-free!)
    await visit(ada, "#/decisions");
    await ada.getByTestId("decisions-precedents-tab").click();
    await expect(ada.getByTestId("precedent-search-panel")).toBeVisible();
    await expect(ada.getByTestId("precedent-ranking-mode")).toContainText("Keyword & entity ranking (no model)");

    await ada.getByTestId("precedent-search-query").fill(`Acme renewal 85% ${stamp}`);
    await ada.getByTestId("precedent-search-submit").click();

    const acmeCard = ada.getByTestId(`precedent-card-${acmeDec.id}`);
    await expect(acmeCard).toBeVisible();
    await expect(acmeCard.getByTestId("precedent-one-off-chip")).toContainText("One-off: this case only");
    await expect(acmeCard.getByTestId("precedent-one-off-caution")).toContainText("do not treat as standing policy");
    await expect(acmeCard.getByTestId(`precedent-conditions-${acmeDec.id}`)).toContainText("Full year paid in advance");
    await expect(acmeCard.getByTestId(`precedent-conditions-${acmeDec.id}`)).toContainText("Watchable");

    // Click recurring exception check -> 3 one-off exceptions trigger policy review banner!
    await acmeCard.getByTestId(`precedent-check-exceptions-${policyId}`).click();
    const excSummary = ada.getByTestId("precedent-exception-summary");
    await expect(excSummary).toBeVisible();
    await expect(excSummary).toContainText("3 one-off exception");
    await expect(excSummary).toContainText("Consider changing the policy");

    // -------------------------------------------------------------------------
    // 2. Z.5 Required rationale blocking & bitemporal Rationale History (model-free)
    // -------------------------------------------------------------------------
    const reqDec = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
      question: `Required rationale policy decision ${stamp}?`,
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      fields: { rationaleRequired: true },
      options: [{ title: "Approve standard terms", summary: "Keep 80% standard discount ceiling" }],
    });

    await visit(ada, `#/decisions/${encodeURIComponent(reqDec.id)}`);
    await expect(ada.getByTestId("decision-rationale-required-hint")).toContainText("Required");
    // No model configured -> zero empty AI draft buttons!
    await expect(ada.getByTestId("decision-rationale-draft-btn")).toHaveCount(0);

    // Submitting with empty rationale MUST be refused with clear message!
    await ada.getByTestId("decision-decide-submit").click();
    await expect(ada.locator(".dc-error")).toContainText("Rationale is required for this decision type");

    // Fill rationale & decide -> succeeds!
    await ada.getByTestId("decision-decide-rationale").fill("Approved standard 80% ceiling to preserve margin.");
    await ada.getByTestId("decision-decide-submit").click();
    await expect(ada.getByTestId("decision-outcome-box")).toBeVisible();
    await expect(ada.getByTestId("decision-rationale-text")).toContainText("Approved standard 80% ceiling");

    // Edit rationale -> creates v2 and preserves v1 in bitemporal Rationale History!
    await ada.getByTestId("decision-rationale-edit-toggle").click();
    await ada.getByTestId("decision-rationale-edit-input").fill("Updated rationale: standard 80% ceiling confirmed with finance.");
    await ada.getByTestId("decision-rationale-edit-save").click();
    await expect(ada.getByTestId("decision-rationale-text")).toContainText("Updated rationale: standard 80% ceiling");

    await ada.getByTestId("decision-rationale-history-toggle").click();
    const histList = ada.getByTestId("decision-rationale-history-list");
    await expect(histList).toBeVisible();
    await expect(histList).toContainText("v2");
    await expect(histList).toContainText("v1");

    // Finding #17: Read-only informed viewer Grace must NOT see the rationale edit toggle!
    await visit(grace, `#/decisions/${encodeURIComponent(reqDec.id)}`);
    await expect(grace.getByTestId("decision-outcome-box")).toBeVisible();
    await expect(grace.getByTestId("decision-rationale-edit-toggle")).toHaveCount(0);

    // -------------------------------------------------------------------------
    // 3. Configure model stub -> Decision Brief tab with W badge, X Good/Bad feedback & Share confidentiality
    // -------------------------------------------------------------------------
    const conn = await call<{ id: string }>(hedy, "models.connection.create", {
      preset: "openai-compatible",
      name: `BP75 Brief Stub ${stamp}`,
      address: stub.url,
      key: STUB_KEY,
    });
    connectionId = conn.id;
    await call(hedy, "models.connection.test", { id: conn.id });
    await call(hedy, "models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnFeature(hedy, ["decisions.assistant", "copilot.assistant"]);

    // Create public doc (shared with Grace) + private confidential sheet (Ada ONLY!)
    const publicDoc = await call<{ id: string }>(ada, "office.document.create", {
      kind: "doc",
      name: `Public Discount Guide ${stamp}`,
      markdown: "# Public Discount Guide\nStandard cap is 80%.",
    });
    await call(ada, "drive.access.grant", {
      id: publicDoc.id,
      subject: { kind: "user", id: graceId },
      role: "viewer",
    });
    const secretSheetName = `Executive Margin Floor Secret ${stamp}`;
    const secretSheet = await call<{ id: string }>(ada, "office.document.create", {
      kind: "sheet",
      name: secretSheetName,
      rows: [["Metric", "Floor"], ["Margin", "72%"]],
    });

    const briefDec = await call<{ id: string; options: Array<{ id: string }> }>(ada, "decisions.decision.create", {
      question: `DeltaCorp renewal 85% discount exception ${stamp}?`,
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "this_case_only",
      fields: { outsideDiscussion: true },
      options: [
        { title: "80% list tier", summary: "Standard renewal discount", cost: "$10k concession", risks: ["Renewal risk"] },
        { title: "85% one-off tier", summary: "Single-order 85% with full-year prepay", cost: "$15k concession", risks: ["Price anchor risk"] },
      ],
    });
    const optAId = briefDec.options[0].id;
    const optBId = briefDec.options[1].id;

    await call(ada, "decisions.material.attach", {
      decisionId: briefDec.id,
      kind: "document",
      title: `Public Discount Guide ${stamp}`,
      sourceResourceType: "drive.file",
      sourceResourceId: publicDoc.id,
      knownAt: new Date().toISOString(),
      driftSummary: "Conflict: competing discount limits (80% vs 85%).",
    });
    await call(ada, "decisions.material.attach", {
      decisionId: briefDec.id,
      kind: "sheet",
      title: secretSheetName,
      sourceResourceType: "drive.file",
      sourceResourceId: secretSheet.id,
      knownAt: new Date().toISOString(),
    });

    // Script stub responses for Ada's brief + Grace's regenerated shared brief
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [
          {
            text: JSON.stringify({
              optionsAndTradeoffs: [
                { optionId: optAId, pros: ["Matches standard policy"], cons: ["Higher churn risk"] },
                { optionId: optBId, pros: ["Secures annual prepayment upfront"], cons: ["One-off exception risks future discount pressure"] },
              ],
              recommendation: {
                optionId: optBId,
                optionVersion: 1,
                confidence: 0.84,
                summary: "Recommend 85% one-off tier conditional on full-year prepayment.",
                strongestArgumentAgainst: "Repeated one-off 85% exceptions may normalize deeper discounts.",
                whatWouldChangeIt: "If customer declines full-year upfront payment.",
              },
              unknowns: ["Legal turnaround time for the renewal addendum."],
            }),
          },
          {
            text: JSON.stringify({
              optionsAndTradeoffs: [
                { optionId: optAId, pros: ["Follows public discount guide"], cons: ["Churn risk"] },
                { optionId: optBId, pros: ["Upfront prepayment"], cons: ["Requires one-off exception"] },
              ],
              recommendation: {
                optionId: optBId,
                optionVersion: 1,
                confidence: 0.78,
                summary: "Recommend 85% one-off tier based on readable guidelines.",
                strongestArgumentAgainst: "Exceptions may raise expectations on renewal.",
                whatWouldChangeIt: "If annual prepayment is removed.",
              },
              unknowns: ["Restricted sources omitted under recipient permissions."],
            }),
          },
        ],
      }),
    });

    // Reload Ada's session with model configured and open Brief tab!
    await visit(ada, `#/decisions/${encodeURIComponent(briefDec.id)}`);
    await ada.getByTestId("decision-detail-tab-brief").click();
    await expect(ada.getByTestId("decision-brief-panel")).toBeVisible();

    await ada.getByTestId("decision-brief-generate").click();
    await expect(ada.getByTestId("decision-brief-content")).toBeVisible();

    // Verify Requirement W AI-generated badge, counter-argument, what would change it, partial context banner,
    // one-off precedent chip, conflict badge, and Requirement X quiet Good/Bad feedback controls!
    await expect(ada.getByTestId("decision-brief-ai-badge")).toContainText("AI-generated");
    await expect(ada.getByTestId("decision-brief-partial-banner")).toContainText("Part of the discussion happened outside the workspace");
    await expect(ada.getByTestId("decision-brief-counter-argument")).toContainText("normalize deeper discounts");
    await expect(ada.getByTestId("decision-brief-what-changes")).toContainText("full-year upfront payment");
    await expect(ada.getByTestId("decision-brief-tradeoffs")).toContainText("85% one-off tier");
    await expect(ada.getByTestId("decision-brief-precedents").getByTestId("brief-precedent-one-off-chip").first()).toContainText("One-off: this case only");
    await expect(ada.getByTestId("decision-brief-conflict-badge")).toContainText("Knowledge conflict");

    // Click Requirement X Level-2 "Good" feedback control on the brief!
    const fbWrap = ada.getByTestId("decision-brief-feedback");
    await expect(fbWrap.getByTestId("ai-feedback-controls")).toBeVisible();
    await fbWrap.getByTestId("ai-feedback-good").click();
    await expect(fbWrap.getByTestId("ai-feedback-ack")).toContainText("Thanks for the feedback");

    // Share brief with Grace (with a note!) -> regenerates under Grace's live rights without leaking recipient counts to Ada!
    await ada.getByTestId("decision-brief-share-toggle").click();
    await ada.getByTestId("decision-brief-share-recipient").fill(graceId);
    await ada.getByTestId("decision-brief-share-note-input").fill("Please review before Friday.");
    await ada.getByTestId("decision-brief-share-submit").click();
    await expect(ada.getByTestId("decision-brief-share-summary")).toContainText("Regenerated under");
    await expect(ada.getByTestId("decision-brief-share-summary")).not.toContainText("omitted");

    // Grace opens Brief tab -> sees her regenerated brief, sender note, redacted notice, and ZERO leak of secret sheet!
    await visit(grace, `#/decisions/${encodeURIComponent(briefDec.id)}`);
    await grace.getByTestId("decision-detail-tab-brief").click();
    await expect(grace.getByTestId("decision-brief-content")).toBeVisible();
    await expect(grace.getByTestId("decision-brief-share-note")).toContainText("Please review before Friday.");
    await expect(grace.getByTestId("decision-brief-redacted-count")).toContainText("1 restricted source omitted");
    await expect(grace.getByTestId("decision-brief-content")).not.toContainText(secretSheetName);
  } finally {
    if (connectionId) {
      await workIn(hedy, "default").catch(() => undefined);
      await turnOffFeature(hedy, ["decisions.assistant", "copilot.assistant"]).catch(() => undefined);
      await call(hedy, "models.connection.remove", { id: connectionId }).catch(() => undefined);
    }
    await closeAccounts(accounts);
    await stub.close();
  }
});
