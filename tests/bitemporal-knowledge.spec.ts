import { expect, test } from "@playwright/test";
import { api, call as accountCall, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { SERVER, startEmpty } from "./support/workspace";

test.describe("BP68 Bitemporal Knowledge (U.1–U.8, ADR 0081)", () => {
  test.beforeEach(startEmpty);

  test("U.1/U.2/U.3/U.5/U.6: policy asOf, correction history, Admin Conflicts review UI, and erasure", async ({ page, request }) => {
    const cap = async <T = Record<string, unknown>>(id: string, input: object): Promise<T> => {
      const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
      expect(res.status(), `${id}: ${await res.text()}`).toBe(200);
      return (await res.json()) as T;
    };
    const mcp = async <T = Record<string, unknown>>(name: string, args: object): Promise<T> => {
      const res = await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
        headers: { Accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      });
      expect(res.status()).toBe(200);
      const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
      expect(body.result.isError, JSON.stringify(body.result)).not.toBe(true);
      return JSON.parse(body.result.content[0].text) as T;
    };

    const stamp = Date.now();

    // --- Scenario 1: Price policy changed on 1 October 2026 ---
    const q3Doc = await cap<{ id: string }>("office.document.create", {
      kind: "doc",
      name: `PricePolicy-Q3-${stamp}`,
      text: "Enterprise pricing is $40 per seat effective 1 January 2026.",
    });
    const q4Doc = await cap<{ id: string }>("office.document.create", {
      kind: "doc",
      name: `PricePolicy-Q4-${stamp}`,
      text: "Enterprise pricing is $55 per seat effective 1 October 2026.",
    });
    const policyKey = `Policy:e2e-${stamp}:pricePerSeat`;
    await cap("knowledge.fact.record", {
      factKey: policyKey,
      subject: { type: "Topic", id: `topic-price-${stamp}`, name: "Enterprise pricing" },
      predicate: "pricePerSeat",
      value: "$40 per seat",
      source: { workspace: "default", type: "drive.file", id: q3Doc.id },
      text: "Enterprise pricing is $40 per seat effective 1 January 2026.",
      extracted: true,
      confidence: 0.95,
      mode: "assert",
    });
    await cap("knowledge.fact.record", {
      factKey: policyKey,
      subject: { type: "Topic", id: `topic-price-${stamp}`, name: "Enterprise pricing" },
      predicate: "pricePerSeat",
      value: "$55 per seat",
      source: { workspace: "default", type: "drive.file", id: q4Doc.id },
      text: "Enterprise pricing is $55 per seat effective 1 October 2026.",
      extracted: true,
      confidence: 0.98,
      mode: "supersede_valid",
    });

    const sep30 = await cap<{ facts: { value: string; sources: { resource: { id: string } }[] }[] }>("knowledge.facts.list", {
      factKey: policyKey,
      asOf: "2026-09-30",
    });
    expect(sep30.facts).toHaveLength(1);
    expect(sep30.facts[0].value).toBe("$40 per seat");
    expect(sep30.facts[0].sources[0].resource.id).toBe(q3Doc.id);

    const todayMcp = await mcp<{ facts: { value: string; sources: { resource: { id: string } }[] }[] }>("knowledge_facts_list", {
      factKey: policyKey,
    });
    expect(todayMcp.facts).toHaveLength(1);
    expect(todayMcp.facts[0].value).toBe("$55 per seat");
    expect(todayMcp.facts[0].sources[0].resource.id).toBe(q4Doc.id);

    // --- Scenario 2: Fact corrected without overwriting + knowledge.fact.history ---
    const budgetDoc = await cap<{ id: string }>("office.document.create", {
      kind: "doc",
      name: `ApolloBudget-${stamp}`,
      text: "Apollo Q4 budget record.",
    });
    const budgetKey = `Project:apollo-${stamp}:budget`;
    const firstBudget = await cap<{ fact: { id: string; recordedAt: number } }>("knowledge.fact.record", {
      factKey: budgetKey,
      subject: { type: "Project", id: `proj-${stamp}`, name: "Apollo" },
      predicate: "budget",
      value: "$120,000",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      validFrom: "2026-10-01",
      mode: "assert",
    });
    const beforeCorrection = firstBudget.fact.recordedAt;
    await page.waitForTimeout(25);
    const secondBudget = await cap<{ fact: { id: string; recordedAt: number } }>("knowledge.fact.record", {
      factKey: budgetKey,
      subject: { type: "Project", id: `proj-${stamp}`, name: "Apollo" },
      predicate: "budget",
      value: "$150,000",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      validFrom: "2026-10-01",
      mode: "correct",
    });
    expect(secondBudget.fact.recordedAt).toBeGreaterThan(beforeCorrection);

    const knownBefore = await cap<{ facts: { value: string }[] }>("knowledge.facts.list", {
      factKey: budgetKey,
      asOf: "2026-10-15",
      knownAt: beforeCorrection,
    });
    expect(knownBefore.facts[0]?.value).toBe("$120,000");

    const historyMcp = await mcp<{ versions: { value: string; recordedAt: number; supersededAt: number | null }[] }>(
      "knowledge_fact_history",
      { factKey: budgetKey },
    );
    expect(historyMcp.versions).toHaveLength(2);
    expect(historyMcp.versions[0].value).toBe("$120,000");
    expect(historyMcp.versions[0].supersededAt).toBe(secondBudget.fact.recordedAt);
    expect(historyMcp.versions[1].value).toBe("$150,000");
    expect(historyMcp.versions[1].supersededAt).toBeNull();

    // --- Scenario 3: Two contracts disagree -> Admin › Apps › Knowledge Conflicts review UI ---
    const contractA = await cap<{ id: string }>("office.document.create", {
      kind: "doc",
      name: `GlobexMaster-${stamp}`,
      text: "Globex renewal effective date is 2026-11-01.",
    });
    const contractB = await cap<{ id: string }>("office.document.create", {
      kind: "doc",
      name: `GlobexAddendum-${stamp}`,
      text: "Globex renewal effective date is 2026-12-01.",
    });
    const contractKey = `Document:globex-${stamp}:effectiveDate`;
    await cap("knowledge.fact.record", {
      factKey: contractKey,
      subject: { type: "Document", id: `contract-globex-${stamp}`, name: "Globex Renewal" },
      predicate: "effectiveDate",
      value: "2026-11-01",
      source: { workspace: "default", type: "drive.file", id: contractA.id },
      validFrom: "2026-10-01",
      mode: "assert",
    });
    const raised = await cap<{ fact: { id: string }; conflict?: { id: string; status: string } }>("knowledge.fact.record", {
      factKey: contractKey,
      subject: { type: "Document", id: `contract-globex-${stamp}`, name: "Globex Renewal" },
      predicate: "effectiveDate",
      value: "2026-12-01",
      source: { workspace: "default", type: "drive.file", id: contractB.id },
      validFrom: "2026-10-15",
      mode: "assert",
    });
    expect(raised.conflict?.status).toBe("open");
    const conflictId = raised.conflict!.id;

    // Open Admin › Apps › Knowledge and resolve the conflict in the GM3 Conflicts queue!
    await page.goto("/#/admin/knowledge");
    const conflictsSection = page.getByRole("region", { name: "Conflicts", exact: true });
    await expect(conflictsSection).toBeVisible();
    const conflictCard = conflictsSection.locator(`[data-conflict-id="${conflictId}"]`);
    await expect(conflictCard).toBeVisible();
    await expect(conflictCard).toContainText("2026-11-01");
    await expect(conflictCard).toContainText("2026-12-01");

    await conflictCard.getByLabel("Resolution note (optional)").fill("Signed addendum overrides draft.");
    const winningCandidate = conflictCard.locator(`[data-fact-id="${raised.fact.id}"]`);
    await winningCandidate.getByRole("button", { name: "Accept this value" }).click();

    await expect(conflictsSection.getByRole("status").first()).toContainText("Resolved conflict for effectiveDate");
    // Open list no longer shows the conflict; Resolved tab displays it with winner badge and note.
    await expect(conflictsSection.locator(`[data-conflict-id="${conflictId}"]`)).toHaveCount(0);
    await conflictsSection.getByRole("tab", { name: "Resolved" }).click();
    const resolvedCard = conflictsSection.locator(`[data-conflict-id="${conflictId}"]`);
    await expect(resolvedCard).toBeVisible();
    await expect(resolvedCard).toContainText("Accepted value");
    await expect(resolvedCard).toContainText("Signed addendum overrides draft.");

    // After resolution, active facts return only winning value while history preserves both versions.
    const afterActive = await cap<{ facts: { value: string; inConflict: boolean }[] }>("knowledge.facts.list", {
      factKey: contractKey,
    });
    expect(afterActive.facts).toHaveLength(1);
    expect(afterActive.facts[0].value).toBe("2026-12-01");
    expect(afterActive.facts[0].inConflict).toBe(false);

    // --- Scenario 5: Erasure wins over history ---
    const eraseKey = `Person:local-user:personalNote-${stamp}`;
    await cap("knowledge.fact.record", {
      factKey: eraseKey,
      subject: { type: "Person", id: "local-user", principal: "local-user", name: "Local User" },
      predicate: `personalNote-${stamp}`,
      value: "SENSITIVE_ERASE_V1",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      principalId: "local-user",
      validFrom: "2026-09-01",
      mode: "assert",
    });
    await cap("knowledge.fact.record", {
      factKey: eraseKey,
      subject: { type: "Person", id: "local-user", principal: "local-user", name: "Local User" },
      predicate: `personalNote-${stamp}`,
      value: "SENSITIVE_ERASE_V2",
      source: { workspace: "default", type: "drive.file", id: budgetDoc.id },
      principalId: "local-user",
      validFrom: "2026-10-01",
      mode: "correct",
    });
    const beforeErase = await cap<{ versions: unknown[] }>("knowledge.fact.history", { factKey: eraseKey });
    expect(beforeErase.versions).toHaveLength(2);

    const erased = await cap<{ factsDeleted: number }>("knowledge.person.erase", {
      userId: "local-user",
      reason: "E2E erasure test",
    });
    expect(erased.factsDeleted).toBeGreaterThanOrEqual(2);
    const afterErase = await cap<{ versions: unknown[] }>("knowledge.fact.history", { factKey: eraseKey });
    expect(afterErase.versions).toHaveLength(0);
  });

  test("U.4 (ADR 0081): person removed from a folder receives zero past facts for any asOf or fact history", async ({ browser }) => {
    test.setTimeout(120_000);
    const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [, ada, grace] = accounts;
    try {
      const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
      const stamp = Date.now();
      const folder = await accountCall<{ id: string }>(ada, "drive.folder.create", { name: `SecretSep-${stamp}` });
      const doc = await accountCall<{ id: string }>(ada, "office.document.create", {
        kind: "doc",
        name: `ConfidentialMemo-${stamp}`,
        folder: folder.id,
        text: "Confidential Q3 roadmap target.",
      });
      await accountCall(ada, "drive.access.grant", { id: folder.id, subject: { kind: "user", id: graceId }, role: "viewer" });

      const factKey = `Project:secret-${stamp}:target`;
      await accountCall(ada, "knowledge.fact.record", {
        factKey,
        subject: { type: "Project", id: `proj-secret-${stamp}`, name: "SecretProject" },
        predicate: "target",
        value: "Q3 Confidential Milestone",
        source: { workspace: "default", type: "drive.file", id: doc.id },
        validFrom: "2026-09-01",
        mode: "assert",
      });

      // While Grace has access, she sees the historical fact and its version history.
      const beforeList = await accountCall<{ facts: unknown[] }>(grace, "knowledge.facts.list", {
        factKey,
        asOf: "2026-09-30",
      });
      expect(beforeList.facts).toHaveLength(1);
      const beforeHistory = await accountCall<{ versions: unknown[] }>(grace, "knowledge.fact.history", { factKey });
      expect(beforeHistory.versions).toHaveLength(1);

      // Remove Grace from the folder -> Grace immediately loses access to ALL past facts and history!
      await accountCall(ada, "drive.access.revoke", { id: folder.id, subject: { kind: "user", id: graceId } });

      const afterAsOf = await accountCall<{ facts: unknown[] }>(grace, "knowledge.facts.list", {
        factKey,
        asOf: "2026-09-30",
      });
      expect(afterAsOf.facts).toHaveLength(0);
      const afterHistory = await accountCall<{ versions: unknown[] }>(grace, "knowledge.fact.history", { factKey });
      expect(afterHistory.versions).toHaveLength(0);

      // Ada (owner) still sees the historical fact.
      const adaStillSees = await accountCall<{ facts: unknown[] }>(ada, "knowledge.facts.list", {
        factKey,
        asOf: "2026-09-30",
      });
      expect(adaStillSees.facts).toHaveLength(1);
    } finally {
      await closeAccounts(accounts);
    }
  });

  test("U.5 (Finding #9): non-admin KG3 entity type owner opens #/admin/knowledge and resolves assigned conflict", async ({ browser }) => {
    test.setTimeout(120_000);
    const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [hedy, ada, grace] = accounts;
    try {
      const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
      const stamp = Date.now();

      // Admin (Hedy) defines org.Contract owned by non-admin member Grace.
      const currentState = await accountCall<{ revision: number; mappings: unknown[] }>(hedy, "knowledge.ontology.settings", {});
      const draft = await accountCall<{ revision: number }>(hedy, "knowledge.ontology.change", {
        action: "draft",
        expectedWorkspace: "default",
        expectedRevision: currentState.revision,
        mappings: [
          ...currentState.mappings,
          { id: `org.Contract${stamp}`, kind: "type", source: "Document", description: "Customer contract", ownerId: graceId },
        ],
      });
      await accountCall(hedy, "knowledge.ontology.change", {
        action: "publish",
        expectedWorkspace: "default",
        expectedRevision: draft.revision,
      });

      const docA = await accountCall<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `OwnerContractA-${stamp}`, text: "Effective 2026-11-01" });
      const docB = await accountCall<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `OwnerContractB-${stamp}`, text: "Effective 2026-12-01" });
      await accountCall(ada, "drive.access.grant", { id: docA.id, subject: { kind: "user", id: graceId }, role: "viewer" });
      await accountCall(ada, "drive.access.grant", { id: docB.id, subject: { kind: "user", id: graceId }, role: "viewer" });

      const factKey = `org.Contract${stamp}:acme:effectiveDate`;
      await accountCall(ada, "knowledge.fact.record", {
        factKey,
        subject: { type: `org.Contract${stamp}`, id: `acme-${stamp}`, name: "Acme Contract" },
        predicate: "effectiveDate",
        value: "2026-11-01",
        source: { workspace: "default", type: "drive.file", id: docA.id },
        validFrom: "2026-10-01",
      });
      const raised = await accountCall<{ fact: { id: string }; conflict?: { id: string } }>(ada, "knowledge.fact.record", {
        factKey,
        subject: { type: `org.Contract${stamp}`, id: `acme-${stamp}`, name: "Acme Contract" },
        predicate: "effectiveDate",
        value: "2026-12-01",
        source: { workspace: "default", type: "drive.file", id: docB.id },
        validFrom: "2026-10-15",
      });
      const conflictId = raised.conflict!.id;

      // Non-admin Grace visits #/admin/knowledge directly -> Conflicts UI loads despite admin.setting.list 403!
      await visit(grace, "#/admin/knowledge");
      const conflictsSection = grace.getByRole("region", { name: "Conflicts", exact: true });
      await expect(conflictsSection).toBeVisible();
      const card = conflictsSection.locator(`[data-conflict-id="${conflictId}"]`);
      await expect(card).toBeVisible();
      await expect(card).toContainText("2026-11-01");
      await expect(card).toContainText("2026-12-01");

      await card.locator(`[data-fact-id="${raised.fact.id}"]`).getByRole("button", { name: "Accept this value" }).click();
      await expect(conflictsSection.getByRole("status").first()).toContainText("Resolved conflict for effectiveDate");
      await expect(conflictsSection.locator(`[data-conflict-id="${conflictId}"]`)).toHaveCount(0);
    } finally {
      await closeAccounts(accounts);
    }
  });
});
