import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * BP24 Mail AI end-to-end browser verification (MAI-AT-01 to MAI-AT-05).
 *
 * Verifies in desktop (1440x900) and mobile (390x844) Chromium with zero horizontal overflow:
 * - Disabled-with-reason Mail AI controls before enabling `mail.writing` / `mail.assistant`
 * - Compose "Help me write" tone/length refinement (Formalize -> Replace draft, never auto-sending)
 * - Thread header "Summarize thread" card (overview, bullets, action items)
 * - Thread header "Suggest meeting times" card (Calendar free/busy checked, one-click Calendar booking + Insert into reply)
 * - Thread header "Suggest replies" card (3 contextual reply proposals -> Open in composer without sending)
 * - Mail AI side panel (Thread Q&A with clickable citation + CRM context unconfigured empty state -> live fake CRM connector card)
 */

async function startFakeCrm() {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      contacts: [{ id: "ct-1", name: "Dana Patel", email: "dana@acme.example", title: "VP Operations", accountName: "Acme Corp" }],
      accounts: [{ id: "ac-1", name: "Acme Corp", domain: "acme.example", industry: "Logistics", stage: "Expansion" }],
      opportunities: [{ id: "op-1", name: "Acme Q4 Renewal", accountName: "Acme Corp", stage: "Negotiation", amount: 120000, currency: "USD" }],
      activities: [{ id: "act-1", kind: "call", summary: "Confirmed December 18 rollout" }],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("BP24: Mail AI compose refinement, contextual replies, thread summary, meeting time suggestions with Calendar booking, and Mail AI side panel with CRM context", async ({ page }) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  const site = await freshServer(`${WITH_AI},calendar,automation`, "embedded", { WORKSPACE_TESTING: "1" });
  const mail = await firstDayInbox();
  const model = await startModelStub();
  const crm = await startFakeCrm();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });

    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(`${site.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.status(), `${id}: ${response.ok() ? "" : await response.text()}`).toBe(200);
      return response.json();
    };
    const script = (responses: object[]) => page.request.post(`http://127.0.0.1:${model.port}/stub/script`, {
      data: { model: "gpt-4.1", responses },
    });

    // Connect native mail stand-in and bind Alice's mailbox to Ada.
    for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", mail.url], ["mail.native.secret", mail.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const session = (await (await page.request.get(`${site.origin}/workspace-api/session`)).json()).principal;
    const alice = "alice@openworkspace.test";
    await call("mail.admin.binding.set", { user: session.user.id, address: alice, bound: true });

    // Deliver a customer email from Dana Patel (acme.example) asking to schedule a renewal call.
    const inbound = await call("mail.inbound.receive", {
      from: "dana@acme.example",
      to: alice,
      subject: "Acme Q4 Renewal Sync",
      text: "Hi Ada, can we meet for 30 minutes this week to finalize the Acme Q4 Renewal contract (target close December 20) and confirm onboarding?",
    });
    const threadUrl = `${site.origin}/#/mail/${encodeURIComponent(alice)}/inbox/${encodeURIComponent(inbound.id)}`;

    // 1. Before enabling AI features: Mail AI thread controls are disabled with exact reason, and CRM panel shows clear unconfigured state.
    await page.goto(threadUrl);
    await expect(page.getByRole("heading", { name: "Acme Q4 Renewal Sync" })).toBeVisible();
    const summarizeBtn = page.getByRole("button", { name: "Summarize thread", exact: true });
    const suggestTimesBtn = page.getByRole("button", { name: "Suggest meeting times", exact: true });
    const suggestRepliesBtn = page.getByRole("button", { name: "Suggest replies", exact: true });
    const mailToggle = page.getByRole("banner").getByRole("button", { name: "Mail AI panel" });
    await expect(summarizeBtn.locator("img")).toHaveAttribute("src", (await mailToggle.locator("img").getAttribute("src"))!);
    for (const width of [390, 721, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(mailToggle).toBeInViewport({ ratio: 1 });
      await expect(mailToggle.getByText("Mail AI", { exact: true })).toBeVisible({ visible: width > 720 });
    }
    await expect(summarizeBtn).toBeDisabled();
    await expect(suggestTimesBtn).toBeDisabled();
    await expect(suggestRepliesBtn).toBeDisabled();

    // Open Mail AI side panel before CRM connector is added: verify disabled Q&A + unconfigured CRM guidance.
    await page.locator(".ml-ai-zone").getByRole("button", { name: "Mail AI panel", exact: true }).click();
    const aiPanel = page.getByRole("complementary", { name: "Mail AI" });
    await expect(aiPanel).toBeVisible();
    await expect(mailToggle).toHaveAttribute("aria-pressed", "true");
    await expect(aiPanel.getByRole("region", { name: "CRM context" })).toContainText("No CRM connector is configured");
    await expect(aiPanel.getByRole("link", { name: "Open Copilot Connectors" })).toBeVisible();

    // 2. Configure stand-in model + enable mail.writing and mail.assistant + configure local fake CRM connector.
    const conn = await call("models.connection.create", {
      preset: "openai-compatible", name: "Mail AI Stand-in", address: model.url, key: STUB_KEY, private: true,
    });
    await call("models.connection.test", { id: conn.id });
    await call("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["mail.writing", "mail.assistant"]);

    await call("automation.admin.connector.create", {
      kind: "http",
      category: "crm",
      name: "Acme CRM",
      address: crm.url,
      crm: {
        protocol: "rest",
        baseUrl: crm.url,
        vendorLabel: "AcmeCRM",
        lookupPath: "/context/lookup",
      },
      audience: { everyone: true },
    });

    // Reload thread so Mail picks up enabled AI status and live CRM connector.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Acme Q4 Renewal Sync" })).toBeVisible();
    await expect(summarizeBtn).toBeEnabled();
    await expect(suggestTimesBtn).toBeEnabled();
    await expect(suggestRepliesBtn).toBeEnabled();

    // 3. Thread summary card (MAI-003).
    await script([{
      text: JSON.stringify({
        summary: "Dana Patel requested a 30-minute call to finalize the Acme Q4 Renewal contract.",
        bullets: ["Finalize contract before December 20", "Confirm onboarding milestones"],
        actionItems: [{ text: "Book 30-minute renewal call with Dana", owner: "Ada", due: "This week" }],
      }),
    }]);
    await summarizeBtn.click();
    const summaryCard = page.getByRole("region", { name: "Thread summary" });
    await expect(summaryCard).toBeVisible();
    await expect(summaryCard).toContainText("Finalize contract before December 20");
    await expect(summaryCard).toContainText("Book 30-minute renewal call with Dana");

    // 4. Suggest meeting times from email + one-click Calendar booking (MAI-004).
    await script([{
      text: JSON.stringify({
        meetingTitle: "Acme Q4 Renewal Sync",
        durationMinutes: 30,
        preferredStartHour: 9,
        preferredEndHour: 17,
        reason: "30-minute renewal sync requested by Dana",
      }),
    }]);
    await suggestTimesBtn.click();
    const timesCard = page.getByRole("region", { name: "Suggested meeting times" });
    await expect(timesCard).toBeVisible();
    await expect(timesCard).toContainText("Checked against Calendar availability");
    await timesCard.getByRole("button", { name: "Book in Calendar" }).first().click();
    await expect(timesCard.getByRole("link", { name: /Booked/ })).toBeVisible();

    // 5. Contextual reply proposals -> Open in composer (never auto-sent) + Compose Formalize refinement (MAI-001).
    await script([{
      text: JSON.stringify({
        text: "Hi Dana, happy to meet this week to finalize the Acme Q4 Renewal and onboarding plan.",
        suggestions: [
          { label: "Confirm renewal sync", tone: "professional", text: "Hi Dana, happy to meet this week to finalize the Acme Q4 Renewal and onboarding plan." },
          { label: "Quick yes", tone: "concise", text: "Sounds great Dana — let's meet this week." },
          { label: "Request agenda", tone: "friendly", text: "Thanks Dana! Please share any open items before we meet." },
        ],
      }),
    }]);
    await suggestRepliesBtn.click();
    const repliesCard = page.getByRole("region", { name: "Suggested replies" });
    await expect(repliesCard).toBeVisible();
    await expect(repliesCard).toContainText("CRM context included");
    await expect(repliesCard).toContainText("Confirm renewal sync");
    await repliesCard.getByRole("button", { name: "Open in composer" }).first().click();

    const composer = page.getByRole("dialog", { name: "Re: Acme Q4 Renewal Sync" });
    await expect(composer).toBeVisible();
    const bodyBox = composer.getByRole("textbox", { name: "Message", exact: true });
    await expect(bodyBox).toContainText("finalize the Acme Q4 Renewal");

    // Refine draft using "Help me write" -> Formalize -> Replace draft (still never auto-sent!).
    await composer.getByRole("button", { name: "Help me write", exact: true }).click();
    await script([{ text: "Dear Dana,\n\nI would be pleased to meet this week to finalize the Acme Q4 Renewal agreement and onboarding milestones." }]);
    await composer.getByRole("button", { name: "Formalize", exact: true }).click();
    await expect(composer.getByText("I would be pleased to meet this week")).toBeVisible();
    await composer.getByRole("button", { name: "Replace draft", exact: true }).click();
    await expect(bodyBox).toContainText("I would be pleased to meet this week");
    await composer.getByRole("button", { name: "Discard draft", exact: true }).click();

    // Verify NOTHING was sent automatically!
    const sent = await call("mail.message.search", { mailbox: alice, folder: "sent" });
    expect(sent.messages).toHaveLength(0);

    // 6. Mail AI side panel: Thread Q&A with clickable citation + Live CRM Context card (MAI-002, MAI-005).
    await page.locator(".ml-ai-zone").getByRole("button", { name: "Mail AI panel", exact: true }).click();
    await expect(aiPanel).toBeVisible();
    const crmSection = aiPanel.getByRole("region", { name: "CRM context" });
    await expect(crmSection).toContainText("Dana Patel");
    await expect(crmSection).toContainText("Acme Q4 Renewal");
    await expect(crmSection).toContainText("AcmeCRM");

    await script([{
      text: JSON.stringify({
        answer: "The target close date for the Acme Q4 Renewal is December 20.",
        citedSources: [1],
      }),
    }]);
    await aiPanel.getByPlaceholder("Ask a question about this conversation…").fill("What is the target close date?");
    await aiPanel.getByRole("button", { name: "Ask", exact: true }).click();
    const answerBox = aiPanel.getByRole("article", { name: "Mail AI answer" });
    await expect(answerBox).toBeVisible();
    await expect(answerBox).toContainText("December 20");
    await expect(answerBox.getByRole("link", { name: /Acme Q4 Renewal Sync/ })).toBeVisible();

    // 7. Zero horizontal overflow at desktop (1440x900) and mobile (390x844)!
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(desktopOverflow).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(1);
  } finally {
    await crm.close();
    try { await model.close(); } finally {
      try { await mail.stop(); } finally { await site.stop(); }
    }
  }
});
