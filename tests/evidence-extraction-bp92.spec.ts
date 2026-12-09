import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run.ts";
import { startModelStub } from "./support/model-stub.mjs";

/*
 * BP92 Chrome E2E — Forward-Only Evidence Extraction & Batched ExtractionProposalsBanner
 * (Z.17 E.3, E.7, E.16; DEC-BP-107, DEC-BP-116, DEC-AT-102, DEC-AT-116).
 *
 * Exercises in real Chrome against the production build:
 *   1. Model-free P.3 check: with zero model configured, ExtractionProposalsBanner is strictly absent.
 *   2. Configures model (`knowledge.evidence_extract` + `knowledge.evidenceExtraction`), enables
 *      forward-only extraction on a live quote sheet, writes a post-activation Office comment, and
 *      runs `knowledge.extraction.evidence.run` producing 2 inferred proposals (including the
 *      DEC-AT-102 causal link `"the sales lead changed the price because of the manager's comment"`).
 *   3. Opens the Decision detail page as the attributed sales lead:
 *      - Sees the single batched GM3 `ExtractionProposalsBanner` (`"2 inferred evidence proposals from extraction"`
 *        and `"Inferred — does not count as anyone's position"`).
 *      - Expands the banner to inspect the causal link's basis and `84% confidence`.
 *      - Verifies `independentConfirmations` is `0`.
 *      - Clicks **Reject** on the inferred causal link.
 *      - Verifies the item updates to `Rejected` while `independentConfirmations` remains `0`!
 */

function sheetSnapshotWithComment(fileId: string, commentText: string) {
  return JSON.stringify({
    id: fileId,
    sheetOrder: ["s1"],
    sheets: {
      s1: {
        name: "Quote",
        cellData: {
          0: { 0: { v: "Customer" }, 1: { v: "Price" } },
          1: { 0: { v: "Acme" }, 1: { v: "85%" } },
        },
      },
    },
    resources: [
      {
        name: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN",
        data: JSON.stringify({
          s1: [
            {
              id: "cm-e2e-1",
              threadId: "th-e2e-1",
              ref: "B2",
              text: { dataStream: commentText },
            },
          ],
        }),
      },
    ],
  });
}

test("BP92: batched ExtractionProposalsBanner expands basis + confidence and sales lead rejects inferred causal link leaving independentConfirmations at 0", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(
    `${CORE},files,drive,office,exchange,models,knowledge,decisions,notifications`,
    "embedded",
  );
  const models = await startModelStub();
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
    // 1. Set up workspace admin (also acting as the attributed sales lead for the E2E UI flow)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await expect.poll(() => db.accounts.hasAdministratorSignIn()).toBe(true);
    // Skip starter pack if presented
    const cleanSlate = page.getByRole("button", { name: "Continue with Clean Slate" });
    if (await cleanSlate.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await skipStarterPack(page);
    }

    const session = async () =>
      (await (await page.request.get(`${server.origin}/workspace-api/session`)).json()) as {
        modelsConfigured?: boolean;
        principal: { user: { id: string }; workspace: { id: string } };
      };
    await expect.poll(async () => Boolean((await session()).principal?.workspace?.id)).toBe(true);
    const initialSession = await session();
    const salesLeadId = initialSession.principal.user.id;
    const workspaceId = initialSession.principal.workspace.id;
    expect(initialSession.modelsConfigured).toBe(false);

    // 2. Create working decision BEFORE configuring any model
    const createdDecision = await call<{
      id: string;
      options: Array<{ id: string }>;
    }>("decisions.decision.create", {
      question: "Approve Acme Q4 enterprise discount tier?",
      ownerId: salesLeadId,
      deciderIds: [salesLeadId],
      scope: "this_case_only",
      options: [{ title: "85% enterprise tier", summary: "85% list price with annual prepayment" }],
    });
    const optionId = createdDecision.options[0].id;

    // 3. P.3 check in real Chrome: ExtractionProposalsBanner MUST be strictly hidden when no model is configured!
    await page.goto(`${server.origin}/#/decisions/${encodeURIComponent(createdDecision.id)}`);
    await expect(page.getByTestId("decision-evidence-panel")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("extraction-proposals-banner")).toHaveCount(0);

    // 4. Enable `ai.extraction` & `decisions.governance` suites (BP93 default OFF), then configure model connection + `knowledge.evidence_extract` use + `knowledge.evidenceExtraction` feature
    await call("admin.featureSuites.set", { suiteId: "ai.extraction", enabled: true });
    await call("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
    const { id: connection } = await call<{ id: string }>("models.connection.create", {
      name: "Private BP92 E2E Model",
      private: true,
      preset: "openai-compatible",
      address: models.url,
      key: models.key,
    });
    expect((await call<{ ok: boolean }>("models.connection.test", { id: connection })).ok).toBe(true);
    const model = "gpt-4.1-mini";
    await call("models.use.update", {
      use: "knowledge.evidence_extract",
      model: { connection, model },
      fallbacks: [],
      expectedVersion: 0,
    });
    await call("models.feature.enable", {
      feature: "knowledge.evidenceExtraction",
      expectedVersion: 0,
    });
    await expect.poll(async () => (await session()).modelsConfigured).toBe(true);

    // 5. Enable forward-only extraction on the quote sheet, then create post-`enabledAt` Office comment!
    const sheetId = "bp92-e2e-quote-sheet";
    await call("knowledge.extraction.evidence.configure", {
      placeKey: `file:${sheetId}`,
      sourceKind: "office_comment",
      enabled: true,
    });

    const postTs = Date.now() + 5_000;
    await db.files.put(workspaceId, salesLeadId, {
      id: sheetId,
      name: "Acme Q4 Quote Sheet",
      kind: "sheet",
      parentId: null,
      createdAt: postTs,
      modifiedAt: postTs,
      savedAt: postTs,
    });
    await db.files.putContent(workspaceId, sheetId, {
      kind: "snapshot",
      body: sheetSnapshotWithComment(sheetId, "85% is fine, this order only, full year paid in advance."),
    });

    // 6. Script model stub to propose 2 inferred evidence items (including DEC-AT-102 causal link)
    const causalSummary = "the sales lead changed the price because of the manager's comment";
    const basisText = "Manager comment on Acme Q4 Quote Sheet cell B2";
    const scriptResp = await fetch(`http://127.0.0.1:${models.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        responses: [
          {
            text: JSON.stringify({
              proposals: [
                {
                  candidateIndex: 1,
                  decisionId: createdDecision.id,
                  kind: "position",
                  stance: "agree",
                  optionId,
                  optionVersion: 1,
                  attributedUserId: salesLeadId,
                  summary: causalSummary,
                  quote: "85% is fine, this order only, full year paid in advance.",
                  causalLink: {
                    subjectUserId: salesLeadId,
                    action: "changed the price to 85%",
                    becauseOfBasis: basisText,
                  },
                  basis: [basisText],
                  confidence: 0.84,
                },
                {
                  candidateIndex: 1,
                  decisionId: createdDecision.id,
                  kind: "condition",
                  optionId,
                  optionVersion: 1,
                  attributedUserId: salesLeadId,
                  summary: "Full year paid in advance required",
                  conditions: ["Full year paid in advance"],
                  basis: [basisText],
                  confidence: 0.78,
                },
              ],
              newDecisions: [],
            }),
          },
        ],
      }),
    });
    expect(scriptResp.ok).toBe(true);

    const runResult = await call<{
      status: string;
      proposedEvidenceCount: number;
      proposedEvidenceIds: string[];
    }>("knowledge.extraction.evidence.run", {
      placeKey: `file:${sheetId}`,
      sourceKind: "office_comment",
      decisionId: createdDecision.id,
    });
    expect(runResult.status).toBe("completed");
    expect(runResult.proposedEvidenceCount).toBe(2);
    const causalEvidenceId = runResult.proposedEvidenceIds[0];

    // 7. Reload the Decision detail page so `useModelsConfigured()` reflects the configured model!
    await page.reload({ waitUntil: "networkidle" });
    await page.goto(`${server.origin}/#/decisions/${encodeURIComponent(createdDecision.id)}`);

    const banner = page.getByTestId("extraction-proposals-banner");
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("extraction-proposals-count")).toContainText(
      "2 inferred evidence proposals from extraction",
    );
    await expect(page.getByTestId("extraction-inferred-notice")).toContainText(
      "Inferred — does not count as anyone's position",
    );

    // Verify independentConfirmations is 0 BEFORE rejecting
    await expect(page.getByTestId("evidence-independent-count")).toContainText("0");

    // 8. Expand the batched banner to inspect basis + confidence % on the inferred causal link
    await page.getByTestId("extraction-proposals-toggle").click();
    await expect(page.getByTestId("extraction-proposals-list")).toBeVisible();
    await expect(page.getByTestId(`extraction-proposal-summary-${causalEvidenceId}`)).toContainText(causalSummary);
    await expect(page.getByTestId(`extraction-proposal-confidence-${causalEvidenceId}`)).toContainText("84%");
    await expect(page.getByTestId(`extraction-proposal-basis-${causalEvidenceId}`)).toContainText(basisText);

    // 9. Click Reject as the sales lead -> status updates to Rejected, independentConfirmations stays 0!
    await page.getByTestId(`extraction-proposal-reject-${causalEvidenceId}`).click();
    await expect(page.getByTestId(`extraction-proposal-status-${causalEvidenceId}`)).toContainText("Rejected");
    await expect(page.getByTestId("extraction-proposals-count")).toContainText(
      "1 inferred evidence proposal from extraction",
    );
    await expect(page.getByTestId("evidence-independent-count")).toContainText("0");

    // Verify persisted state on backend confirms rejected history and 0 independent confirmations
    const listed = await call<{
      summary: { independentConfirmations: number; rejectedCount: number };
    }>("decisions.evidence.list", { decisionId: createdDecision.id });
    expect(listed.summary.independentConfirmations).toBe(0);
    expect(listed.summary.rejectedCount).toBe(1);
  } finally {
    await db.close();
    await models.close();
    await server.stop();
  }
});
