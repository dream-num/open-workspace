import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP73 — The Decision Object, Its Sources & Three Accumulation Paths (Part Z.1, Z.2, Z.13, Z.14;
 * DEC-BP-AT-01, DEC-BP-AT-09, and the record paths retained by ADR 0122).
 *
 * Exercises the Projects UI in Chrome in model-free mode:
 * - Project records page loads cleanly with the Z.14 no-model notice linking to AI models and MCP setup,
 *   and zero empty or disabled AI controls.
 * - Notifications inbox links to Projects.
 * - Existing record -> add option -> update option to v2
 *   (immutable version history) -> decide with rationale -> reopen (reopenCount = 1).
 * - Chat messages no longer open standalone decisions.
 * - A member starts an approval from a project and sees its pending status.
 * - Outside agent over OAuth creates a decision and AI-labelled brief/recommendation; human confirms.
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

test("the decision dashboard opens a project queue with only the caller's visible decisions", async () => {
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const project = `Renewal ${stamp}`;
  const assigned = await call<{ id: string }>(ada, "projects.decision.create", {
    question: "Who will review the renewal?", projectId: project,
  });
  await call(grace, "projects.decision.create", { question: "Private renewal", projectId: project });
  await visit(ada, "#/projects/records");
  await ada.getByTestId("decision-overview").getByRole("combobox").selectOption(project);
  await expect(ada.getByTestId("decision-metric-total").locator("strong")).toHaveText("1");
  await expect(ada.getByTestId("decision-metric-waiting").locator("strong")).toHaveText("1");
  await ada.getByTestId("decision-metric-waiting").click();
  await expect(ada.getByTestId(`decision-card-${assigned.id}`)).toBeVisible();
  await expect(ada.getByText("Private renewal", { exact: true })).toHaveCount(0);
  await ada.goBack();
  await expect(ada.getByTestId("decision-overview").getByRole("combobox")).toHaveValue(project);
  await ada.getByTestId("decision-metric-waiting").click();
  await expect(ada.getByTestId(`decision-card-${assigned.id}`)).toBeVisible();
  const queueUrl = ada.url();
  await ada.getByTestId(`decision-card-${assigned.id}`).getByRole("link").click();
  await ada.getByRole("button", { name: "Back to records", exact: true }).click();
  await expect(ada).toHaveURL(queueUrl);
  await expect(ada.getByTestId(`decision-card-${assigned.id}`)).toBeVisible();
});

test("the decision secretary receives the open decision by reference under the reader's own permissions", async () => {
  const [, ada, grace] = accounts;
  const { id } = await call<{ id: string }>(ada, "projects.decision.create", { question: "Which policy applies?" });
  await visit(ada, `#/projects/${id}`);
  await expect(ada.getByTestId("decision-detail")).toBeVisible();
  const resolved = ada.waitForResponse(response => response.url().endsWith("/capabilities/copilot.context.resolve")
    && response.request().postDataJSON()?.context?.providerId === "projects.detail" && response.ok());
  await ada.locator('button[data-panel="copilot"]').click();
  const response = await resolved;
  const envelope = response.request().postDataJSON().context;
  const resource = { workspace: "default", type: "projects.decision", id };
  expect(envelope.resources).toEqual([resource]);
  expect(envelope.contentRefs).toContainEqual(expect.objectContaining({ resource, capability: "projects.decision.get", input: { id } }));
  expect((await response.json()).resources).toContainEqual(expect.objectContaining({ ref: resource }));
  const policyRef = { resource, capability: "projects.policy.listPins", input: { decisionId: id }, description: "Pinned policies" };
  const policyContext = { ...envelope, contentRefs: [policyRef] };
  const allowed = await call<{ resources: unknown[] }>(ada, "copilot.context.resolve", { context: policyContext });
  expect(allowed.resources).toContainEqual(expect.objectContaining({ ref: resource }));
  const hidden = await call<{ resources: unknown[]; contentRefs: unknown[] }>(grace, "copilot.context.resolve", { context: policyContext });
  expect(hidden.resources).toEqual([]);
  expect(hidden.contentRefs).toEqual([]);
});

test("BP73: Project records, no-model notice without empty AI controls, existing records, option versions, Chat menu, structured approval, and outside-agent MCP path", async ({ browser }) => {
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  await hedy.setViewportSize({ width: 1440, height: 900 });
  await ada.setViewportSize({ width: 1440, height: 900 });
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

  // 1. Historical records belong to Projects. Notifications has no separate decision inbox.
  await visit(ada, "#/notifications");
  const inbox = ada.getByRole("navigation", { name: "Notifications" });
  await expect(inbox).toBeVisible();
  await expect(inbox.locator('a[href="#/projects/records"]')).toHaveCount(0);
  await visit(ada, "#/projects");
  const records = ada.getByRole("link", { name: "Approval and outcome records", exact: true });
  await expect(records).toHaveAttribute("href", "#/projects/records");
  await records.click();

  // 2. Project records page in model-free mode displays Z.14 notice and ZERO empty AI controls
  const notice = ada.getByTestId("decisions-no-model-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Suggestions and briefs need a model, or your own agent connected over MCP");
  await expect(notice.getByRole("link", { name: "Configure AI models" })).toHaveAttribute("href", "#/admin/p/models.ai");
  await expect(notice.getByRole("link", { name: "Connect an agent over MCP" })).toHaveAttribute("href", "#/connect");
  await expect(ada.getByRole("button", { name: /Generate brief|Ask AI|Ask the secretary/i })).toHaveCount(0);

  // 3. Old creation links no longer open a draft. Existing records still have their options and history.
  await expect(ada.getByRole("button", { name: "New decision" })).toHaveCount(0);
  const manualQuestion = `Select Q2 observability vendor ${stamp}`;
  const record = await call<{ id: string }>(ada, "projects.decision.create", { question: manualQuestion });
  await visit(ada, "#/projects/records?new=1");
  await expect(ada.getByTestId("decision-overview")).toBeVisible();
  await expect(ada.getByTestId("decisions-new-dialog")).toHaveCount(0);
  await ada.setViewportSize({ width: 320, height: 844 });
  // Chrome rounds the scroll offset to whole pixels. The label must fit completely.
  const selected = ada.locator(".dc-nav .dc-active");
  await expect(selected.locator("span")).toBeInViewport({ ratio: 1 });
  await expect.poll(() => selected.evaluate(button => {
    const bounds = button.parentElement!.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    return Math.max(bounds.left - rect.left, rect.right - bounds.right);
  })).toBeLessThanOrEqual(1);
  await ada.setViewportSize({ width: 1440, height: 900 });
  await ada.getByTestId(`decision-card-${record.id}`).getByRole("link").click();

  await expect(ada.getByTestId("decision-detail")).toBeVisible();
  await expect(ada.getByRole("heading", { name: manualQuestion, level: 1 })).toBeVisible();
  await expect(ada.getByTestId("decision-state-badge")).toHaveText("Open");
  await expect(ada.getByTestId("decision-source-badge")).toHaveText("Manual");

  // Add option (v1)
  await ada.getByTestId("decision-add-option-toggle").click();
  await ada.getByTestId("decision-option-title").fill("MetricFlow");
  await ada.getByTestId("decision-option-summary").fill("Managed telemetry at $14k/yr");
  await ada.getByTestId("decision-option-save").click();
  const optionCard = ada.locator('[data-testid^="decision-option-"]').filter({ hasText: "MetricFlow" }).first();
  await expect(optionCard).toBeVisible();
  await expect(optionCard).toContainText("v1");

  // Update option -> increments to v2 and preserves v1 in version history
  await optionCard.locator('[data-testid^="option-edit-"]').click();
  await optionCard.getByTestId("decision-option-edit-summary").fill("Managed telemetry with 90-day retention at $16k/yr");
  await optionCard.getByTestId("decision-option-edit-save").click();
  await expect(optionCard).toContainText("v2");
  await optionCard.getByRole("button", { name: /Version history \(2\)/ }).click();
  await expect(optionCard).toContainText("v1 · Managed telemetry at $14k/yr");
  await expect(optionCard).toContainText("v2 · Managed telemetry with 90-day retention at $16k/yr");

  // Record decision -> Decided state & outcome box with rationale and v2
  await ada.getByTestId("decision-decide-rationale").fill("Best retention-to-cost ratio after v2 revision.");
  await ada.getByTestId("decision-decide-submit").click();
  await expect(ada.getByTestId("decision-state-badge")).toHaveText("Decided");
  await expect(ada.getByTestId("decision-outcome-box")).toContainText("MetricFlow (v2)");
  await expect(ada.getByTestId("decision-outcome-box")).toContainText("Best retention-to-cost ratio after v2 revision.");

  // Reopen -> returns to Open and shows Reopened 1×
  await ada.getByTestId("decision-reopen-btn").click();
  await expect(ada.getByTestId("decision-state-badge")).toHaveText("Open");
  await expect(ada.getByTestId("decision-detail")).toContainText("Reopened 1×");

  // 4. Check the message menu even with an active project
  const room = await call<{ id: string }>(ada, "chat.conversation.create", {
    kind: "space",
    name: `Release Council ${stamp}`,
    people: [graceId],
  });
  const chatMsgText = `Should we freeze schema changes every Friday afternoon? (${stamp})`;
  const sentMsg = await call<{ id: string }>(ada, "chat.message.send", {
    conversation: room.id,
    text: chatMsgText,
  });
  const chatGoal = await call<{ id: string }>(ada, "projects.project.create", { title: "Release review", createPrimaryDecision: false });
  try {
    await visit(ada, `#/chat/c/${room.id}`);
    const msgArticle = ada.getByRole("log", { name: "Messages" }).locator(`[id="message-${sentMsg.id}"]`);
    await expect(msgArticle).toBeVisible();
    await msgArticle.locator("[data-message-content]").hover();
    await msgArticle.getByRole("button", { name: "More options" }).click();
    await expect(msgArticle.getByTestId("chat-use-as-evidence")).toBeVisible();
    await expect(msgArticle.getByTestId("chat-make-decision")).toHaveCount(0);
    await ada.keyboard.press("Escape");
  } finally {
    await call(ada, "projects.project.archive", { projectId: chatGoal.id, note: "Chat entry verified" });
  }

  // 5. Launch a structured approval in Projects without leaving an active project on the account.
  const tmpl = await call<{ id: string }>(hedy, "approvals.template.create", {
    slug: `expense-bp73-${stamp}`,
    name: `Expense BP73 ${stamp}`,
    description: "Structured decision test approval.",
    formSchema: { fields: [{ id: "amount", label: "Amount", type: "number", required: true }] },
    chainSpec: {
      nodes: [{ id: "s1", kind: "step", label: "Owner", mode: "any_one", target: { kind: "users", userIds: [adaId] } }],
    },
  });
  await call(hedy, "approvals.template.publish", { id: tmpl.id });
  const approvalTitle = `Hardware exception ${stamp}`;
  const project = await call<{ id: string }>(grace, "projects.project.create", {
    title: approvalTitle, createPrimaryDecision: false,
  });
  try {
    await visit(grace, `#/projects/p/${project.id}`);
    await grace.getByRole("navigation", { name: approvalTitle }).getByRole("button", { name: "Approvals" }).click();
    await grace.getByTestId("goal-start-approval-btn").click();
    await grace.getByTestId("goal-approval-template-select").selectOption(tmpl.id);
    await grace.getByLabel("Amount", { exact: false }).fill("1500");
    await grace.getByTestId("goal-approval-submit-btn").click();
    await expect(grace.locator('[data-testid^="goal-oa-approval-"]').filter({ hasText: approvalTitle })).toContainText("Pending");
  } finally {
    await call(grace, "projects.project.archive", { projectId: project.id, note: "Project approval verified" });
  }

  // 6. Outside agent over OAuth creates a decision & AI-labelled brief; human Ada confirms it in UI
  const agentToken = await connectOutsideAgent(hedy, `DecisionHelper ${stamp}`, "default");
  const agentReq = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${agentToken}` } })).request;
  const agentQuestion = `Switch CDN tier to CloudEdge ${stamp}`;
  const agentCreatedResp = await agentReq.post(api("capabilities/projects.decision.create"), {
    data: {
      question: agentQuestion,
      deciderIds: [adaId],
      options: [
        { title: "Keep current CDN", summary: "No change, $42k/yr" },
        { title: "Switch to CloudEdge", summary: "Saves $6k/yr" },
      ],
    },
  });
  expect(agentCreatedResp.ok(), await agentCreatedResp.text()).toBe(true);
  const agentDec = (await agentCreatedResp.json()) as { id: string; options: Array<{ id: string }> };

  const agentRecResp = await agentReq.post(api("capabilities/projects.recommend"), {
    data: {
      decisionId: agentDec.id,
      optionId: agentDec.options[1].id,
      confidence: 0.82,
      briefSummary: "CloudEdge cuts annual egress spend by $6k with zero SLA regression.",
      proposedRationale: "Adopt CloudEdge during January maintenance window.",
    },
  });
  expect(agentRecResp.ok(), await agentRecResp.text()).toBe(true);

  // Verify project record list shows both the Structured approval decision and the Outside agent decision
  await visit(ada, "#/projects/records");
  const approvalCard = ada.locator('[data-testid^="decision-card-"]').filter({ hasText: approvalTitle }).first();
  await expect(approvalCard).toBeVisible();
  await expect(approvalCard).toContainText("Structured");

  const outsideCard = ada.locator('[data-testid^="decision-card-"]').filter({ hasText: agentQuestion }).first();
  await expect(outsideCard).toBeVisible();
  await expect(outsideCard).toContainText("Outside agent");
  await outsideCard.getByRole("link", { name: agentQuestion }).click();

  await expect(ada.getByTestId("decision-source-badge")).toHaveText("Outside agent");
  await expect(ada.getByTestId("decision-detail")).toContainText("CloudEdge cuts annual egress spend by $6k");
  await expect(ada.getByTestId("decision-detail")).toContainText("AI");
  await ada.getByTestId("decision-decide-rationale").fill("Confirmed outside agent recommendation.");
  await ada.getByTestId("decision-decide-submit").click();
  await expect(ada.getByTestId("decision-state-badge")).toHaveText("Decided");
});
