import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

test("Employee reads AI learning data notice and saves self-service opt-out in Settings", async ({ page, request }) => {
  const stubConnRes = await request.post(`${SERVER}/workspace-api/capabilities/models.connection.create`, {
    data: { preset: "self-hosted", name: "Learning Notice Stub", address: "http://127.0.0.1:1/v1", models: ["stub-chat"], private: true },
  });
  expect(stubConnRes.ok(), await stubConnRes.text()).toBe(true);
  const stubConnId = ((await stubConnRes.json()) as { id: string }).id;
  try {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, {
      data: { suiteId: "ai.operations", enabled: true },
    });
    await request.post(`${SERVER}/workspace-api/capabilities/models.learning.optout.set`, {
      data: { contentOptOut: false, structureOptOut: false },
    });
    await page.goto("/#/settings");
    const learning = page.getByRole("region", { name: "AI learning data notice" });
    await expect(learning).toBeVisible();
    await expect(learning).toContainText(/structure-only/i);
    await expect(learning).toContainText("Content capture is off for your department");

    const contentOptOut = learning.getByLabel("Opt out of content capture for model training");
    await expect(contentOptOut).not.toBeChecked();
    await contentOptOut.check();
    await expect(learning.getByRole("status")).toContainText("Learning data privacy preference saved.");

    await page.reload();
    const learningAfter = page.getByRole("region", { name: "AI learning data notice" });
    await expect(learningAfter.getByLabel("Opt out of content capture for model training")).toBeChecked();
    await learningAfter.getByLabel("Opt out of content capture for model training").uncheck();
    await expect(learningAfter.getByRole("status")).toContainText("Learning data privacy preference saved.");
  } finally {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
    await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConnId } }).catch(() => undefined);
  }
});

test("Admin manages learning capture policy, de-identified release review, TRL export, side-by-side eval, rollout, and rollback", async ({ page, request }) => {
  const api = async (id: string, input: object) => {
    const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(res.status(), `${id} failed: ${await res.text()}`).toBe(200);
    return res.json();
  };
  await api("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });

  // Start a lightweight local OpenAI-compatible model endpoint for side-by-side evaluation & rollout UI.
  const modelServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({
          object: "list",
          data: [
            { id: "baseline-e2e", object: "model" },
            { id: "org-candidate-e2e", object: "model" },
          ],
        }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
        const model = body.model ?? "baseline-e2e";
        const content = model === "org-candidate-e2e"
          ? "Approved renewal summary for [PERSON_1] at [MONEY_1] with [ID_1]."
          : "Generic baseline draft.";
        res.end(JSON.stringify({
          id: `cmpl-${model}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const modelUrl = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;

  let createdConnId: string | undefined;
  try {
    // Create a unique department and register the OpenAI-compatible connection with baseline + candidate models.
    const deptName = `Sales ${Date.now()}`;
    const sales = await api("organization.department.create", { name: deptName });
    const conn = await api("models.connection.create", {
      preset: "openai-compatible",
      name: `Org vLLM E2E ${Date.now()}`,
      address: modelUrl,
      key: "e2e-key",
      private: true,
    });
    createdConnId = conn.id;
    await api("models.connection.test", { id: conn.id });
    await api("models.model.update", { connection: conn.id, model: "baseline-e2e", capabilities: ["chat", "tools", "structured-output"] });
    await api("models.model.update", { connection: conn.id, model: "org-candidate-e2e", capabilities: ["chat", "tools", "structured-output"] });
    await api("models.default.set", { kind: "chat", model: { connection: conn.id, model: "baseline-e2e" } });

    const features = await api("models.feature.list", {});
    const summaries = (features.features as { id: string; version: number; uses: { id: string }[] }[])
      .find((f) => f.uses.some((u) => u.id === "modelsfixture.document"))
      ?? (features.features as { id: string; version: number; uses: { id: string }[] }[])[0];
    const enabledUseId = summaries?.uses[0]?.id ?? "modelsfixture.document";
    if (summaries) {
      await api("models.feature.enable", {
        feature: summaries.id,
        expectedVersion: summaries.version,
        uses: summaries.uses.map((u) => ({ use: u.id, model: { connection: conn.id, model: "baseline-e2e" } })),
      });
    }

    await page.goto("/#/admin/p/models.ai/learning");
    const root = page.getByRole("region", { name: "Learning data" });
    await expect(root).toBeVisible();

    // 1. Enable org-wide content capture via the Capture policies form so the capture records editable pairs.
    const policyCard = root.getByRole("region", { name: "Capture policies" });
    await policyCard.getByLabel("Opt in to content capture for this scope and app (respects employee opt-out)").check();
    await policyCard.getByLabel("Confirm EU employee-representative consultation and Japan APPI employee notice duties").check();
    await policyCard.getByRole("button", { name: "Save capture policy" }).click();
    await expect(root.getByRole("status")).toContainText("Capture policy saved.");

    // Seed an org-wide edited AI output containing PII (Person, Money, Identifier).
    await api("models.learning.capture.record", {
      kind: "ai_outcome",
      app: "copilot",
      outcome: "edited",
      modelId: "baseline-e2e",
      provider: "openai-compatible",
      audience: "org_wide",
      content: {
        prompt: "Draft renewal for Alice Johnson ($25,000, INV-2026-0042).",
        draft: "Initial draft for Alice Johnson at $25,000.",
        edited: "Approved renewal summary for Alice Johnson at $25,000 with INV-2026-0042.",
      },
    });

    // 2. Create dataset definition (with periodStart/periodEnd and de-identification rules), build release, inspect de-identified sample in review queue, approve sample & release.
    const dsCard = root.getByRole("region", { name: "Datasets and releases" });
    await dsCard.getByLabel("Dataset name").fill("Sales Preference Dataset");
    await dsCard.getByLabel("Period start (UTC)").fill("2020-01-01");
    await dsCard.getByLabel("Period end (UTC)").fill("2030-12-31");
    await dsCard.getByLabel("Custom ontology types to redact (comma-separated)").fill("ProjectCode");
    await dsCard.getByRole("button", { name: "Create dataset definition" }).click();
    await expect(root.getByRole("status")).toContainText("Dataset definition created.");

    await dsCard.getByRole("button", { name: "Build release" }).first().click();
    await expect(root.getByRole("status")).toContainText(/Built release v1/);

    await dsCard.getByRole("button", { name: "Review samples" }).first().click();
    const queue = dsCard.getByRole("region", { name: "Human review queue" });
    await expect(queue).toBeVisible();
    await expect(queue).toContainText("[PERSON_1]");
    await expect(queue).toContainText("[MONEY_1]");
    await expect(queue).toContainText("[ID_1]");
    await expect(queue).not.toContainText("Alice Johnson");
    await expect(queue).not.toContainText("INV-2026-0042");

    await queue.getByRole("button", { name: "Approve", exact: true }).first().click();
    await dsCard.getByRole("button", { name: "Approve release" }).first().click();
    await expect(root.getByRole("status")).toContainText("Release approved for export.");

    // 3. Verify private Hugging Face Hub & external S3 export fields (with password-masked token), then run downloadable ZIP export.
    const exportCard = root.getByRole("region", { name: "Export packages" });
    await exportCard.getByLabel("Delivery target").selectOption("huggingface");
    await expect(exportCard.getByLabel("Hugging Face repository (owner/dataset)")).toBeVisible();
    await expect(exportCard.getByLabel("Hugging Face Hub URL (optional)")).toBeVisible();
    await expect(exportCard.getByLabel("Upload token (sealed, never stored plaintext)")).toHaveAttribute("type", "password");
    await exportCard.getByLabel("Delivery target").selectOption("s3");
    await expect(exportCard.getByLabel("S3 bucket")).toBeVisible();
    await expect(exportCard.getByLabel("S3 endpoint URL (optional)")).toBeVisible();
    await expect(exportCard.getByLabel("S3 region (optional)")).toBeVisible();
    await expect(exportCard.getByLabel("Upload token (sealed, never stored plaintext)")).toHaveAttribute("type", "password");
    await exportCard.getByLabel("Delivery target").selectOption("download");
    await exportCard.getByLabel("Release").selectOption({ index: 1 });
    await exportCard.getByRole("button", { name: "Export package" }).click();
    await expect(root.getByRole("status")).toContainText("Export package queued.");
    await expect(exportCard.getByRole("link", { name: "Download ZIP" }).first()).toBeVisible({ timeout: 20_000 });

    // 4. Side-by-side model evaluation, gradual department rollout to Sales, and instant rollback.
    const evalCard = root.getByRole("region", { name: "Model evaluation and department rollout" });
    await evalCard.getByLabel("Evaluation name").fill("Candidate v2 Eval");
    await evalCard.getByLabel("Release").selectOption({ index: 1 });
    await evalCard.getByLabel("AI use").selectOption(enabledUseId);
    await evalCard.getByLabel("Candidate model").selectOption(`${conn.id}/org-candidate-e2e`);
    await evalCard.getByRole("button", { name: "Run side-by-side evaluation" }).click();
    await expect(root.getByRole("status")).toContainText("Side-by-side evaluation completed.");
    await expect(evalCard).toContainText("Candidate v2 Eval");

    await evalCard.getByLabel("Department").selectOption(sales.id);
    await evalCard.getByLabel("Traffic (%)").first().fill("100");
    await evalCard.getByRole("button", { name: "Start rollout" }).click();
    await expect(root.getByRole("status")).toContainText("Rollout activated.");
    await expect(evalCard.getByRole("button", { name: "Roll back" })).toBeVisible();

    // Update rollout traffic inline via `models.learning.rollout.update` before rolling back.
    const activeRolloutRow = evalCard.locator("tbody tr[data-rollout-id]").first();
    await activeRolloutRow.getByLabel("Traffic (%)").fill("50");
    await activeRolloutRow.getByRole("button", { name: "Update %" }).click();
    await expect(root.getByRole("status")).toContainText("Rollout traffic updated to 50%.");

    await evalCard.getByRole("button", { name: "Roll back" }).click();
    await expect(root.getByRole("status")).toContainText("Rollout reverted to baseline model.");
    await expect(evalCard).toContainText("rolled_back");
  } finally {
    await request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
    if (createdConnId) {
      await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: createdConnId } }).catch(() => undefined);
    }
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  }
});

test("Admin uses Ontology Graph View to inspect Core, Module and org. types, filter, and edit an org. type through draft, preview and publish", async ({ page }) => {
  // Resetting Drive leaves published ontology revisions in place across test retries.
  const suffix = Date.now();
  const contract = `org.Contract${suffix}`;
  const renewal = `org.Renewal${suffix}`;
  await page.goto("/#/admin/knowledge");
  const graph = page.getByRole("region", { name: "Ontology graph view" });
  const editor = page.getByRole("region", { name: "Organization ontology mappings" });

  // Core and module nodes are grouped in swimlanes in the graph view by default.
  await expect(graph).toBeVisible();
  await expect(graph.locator('[data-node-id="Person"]')).toBeVisible();
  await expect(graph.locator('[data-node-id="Document"]')).toBeVisible();

  await graph.locator('[data-node-id="Person"]').click();
  await graph.getByRole("group", { name: "Relations" }).getByRole("button", { name: /memberOf/ }).first().press("Enter");
  await expect(graph.getByRole("status")).toContainText("memberOf");
  await graph.getByRole("status").getByRole("button", { name: "Person", exact: true }).click();

  // Create and publish an organization type `org.Contract` (resilient to any pre-existing org.* mappings).
  await editor.getByRole("button", { name: "Add entity type" }).click();
  await editor.getByLabel("Organization term").last().fill(contract);
  await editor.getByLabel("Source term").last().selectOption("Document");
  await editor.getByLabel("Meaning").last().fill("Signed customer contract.");
  await editor.getByRole("button", { name: "Save mapping draft" }).click();
  await expect(editor.getByRole("button", { name: "Save mapping draft" })).toBeDisabled();
  await editor.getByRole("button", { name: "Preview changes" }).click();
  await editor.getByRole("button", { name: "Publish this draft" }).click();

  // Graph updates with the published org.Contract node in the Organization (org.) lane.
  const contractNode = graph.locator(`[data-node-id="${contract}"]`);
  await expect(contractNode).toBeVisible();
  await expect(contractNode).toHaveAttribute("data-node-status", "published");

  // Add an unpublished draft `org.Renewal` and verify it appears as a draft node.
  await editor.getByRole("button", { name: "Add entity type" }).click();
  await editor.getByLabel("Organization term").last().fill(renewal);
  await editor.getByLabel("Source term").last().selectOption("Document");
  await editor.getByLabel("Meaning").last().fill("Annual renewal draft.");
  await editor.getByRole("button", { name: "Save mapping draft" }).click();
  await expect(editor.getByRole("button", { name: "Save mapping draft" })).toBeDisabled();
  const renewalNode = graph.locator(`[data-node-id="${renewal}"]`);
  await expect(renewalNode).toBeVisible();
  await expect(renewalNode).toHaveAttribute("data-node-status", "draft");

  // Filter by source = Organization (org.) -> hides core Person node, keeps org.Contract and org.Renewal.
  await graph.getByLabel("Filter by source").selectOption("organization");
  await expect(graph.locator('[data-node-id="Person"]')).toHaveCount(0);
  await expect(contractNode).toBeVisible();
  await expect(renewalNode).toBeVisible();

  // Filter by the most recent published version -> hides unpublished draft org.Renewal!
  const versionSelect = graph.getByLabel("Ontology version");
  const versionValues = await versionSelect.locator("option").evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
  const latestPublished = versionValues[0]!;
  await versionSelect.selectOption(latestPublished);
  await expect(contractNode).toBeVisible();
  await expect(renewalNode).toHaveCount(0);

  // Reset filters back to current view, click org.Contract in the graph, edit it, preview, and publish!
  await versionSelect.selectOption("");
  await graph.getByLabel("Filter by source").selectOption("");
  await contractNode.click();
  await expect(graph.getByRole("status")).toContainText(contract);

  const contractCard = editor.locator(`[data-mapping-id="${contract}"]`);
  await expect(contractCard.getByLabel("Organization term")).toBeFocused();
  await contractCard.getByLabel("Meaning").fill("Contract updated from ontology graph view.");
  await editor.getByRole("button", { name: "Save mapping draft" }).click();
  await expect(editor.getByRole("button", { name: "Save mapping draft" })).toBeDisabled();
  await editor.getByRole("button", { name: "Preview changes" }).click();
  await expect(editor.getByText(/^Changed terms:/).filter({ hasText: contract })).toBeVisible();
  await editor.getByRole("button", { name: "Publish this draft" }).click();

  await page.reload();
  await editor.getByRole("button").filter({ hasText: contract }).click();
  await expect(page.getByRole("region", { name: "Organization ontology mappings" }).locator(`[data-mapping-id="${contract}"]`).getByLabel("Meaning"))
    .toHaveValue("Contract updated from ontology graph view.");
});
