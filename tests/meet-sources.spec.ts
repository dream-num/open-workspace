import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { expect, test, type Page } from "@playwright/test";
import { callVoiceStandIn } from "../apps/api/src/call-voice.testing.ts";
import { mediaStandIn } from "../apps/api/src/rtc-media.testing.ts";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { turnOnWithDefaults } from "./support/features";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

/*
 * Meeting Sources side panel, grounded Q&A, open questions and private answers in real Chrome (MA6;
 * docs/requirements-agent-host.md: AGH-150 to AGH-154, HAT-47 to HAT-50), measured at 1440×900 desktop and
 * 390×844 phone viewports for docs/ui/meet.md.
 */

const MODULES = `${WITH_AI},rtc,meet,knowledge`;

async function call<T = any>(page: Page, origin: string, id: string, input: object): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return await response.json() as T;
}

async function signInAdmin(page: Page, link: string) {
  await page.goto(link);
  await makeAdministrator(page);
  await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).first()).toBeVisible({ timeout: 60_000 });
}

test("Sources panel displays cited public answers, open questions and requester-only private answers on desktop and phone (HAT-47 to HAT-50)", async ({ browser }, info) => {
  test.setTimeout(240_000);
  const closing: (() => unknown)[] = [];
  const fakeContext = { after: (close: () => unknown) => { closing.push(close); } } as unknown as TestContext;
  const mediaSecret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(fakeContext, mediaSecret);
  const voice = await callVoiceStandIn(fakeContext, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const stub = await startModelStub();
  const server = await freshServer(MODULES, "embedded", {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
  });

  const scriptChat = (responses: Record<string, unknown>[]) =>
    fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses }),
    });

  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const host = await hostContext.newPage();
  const member = await memberContext.newPage();

  try {
    await signInAdmin(host, server.link);

    // Name Ada's agent "Mochi" and connect the stand-in chat model.
    const currentAgent = await call<{ version: number }>(host, server.origin, "copilot.agent.get", {});
    await call(host, server.origin, "copilot.agent.update", { name: "Mochi", expectedVersion: currentAgent.version });
    const conn = await call<{ id: string }>(host, server.origin, "models.connection.create", {
      preset: "openai", name: "Stand-in Chat", address: stub.url, key: STUB_KEY, limits: { concurrency: 16, timeoutMs: 30_000 },
    });
    expect((await call<{ ok: boolean }>(host, server.origin, "models.connection.test", { id: conn.id })).ok).toBe(true);
    await call(host, server.origin, "models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await call(host, server.origin, "models.default.set", { kind: "fast", model: { connection: conn.id, model: "gpt-4.1-mini" } });
    await turnOnWithDefaults(
      (id, input) => call(host, server.origin, id, input),
      ["copilot.callHosting", "knowledge.answers"],
    );

    // Invite Bob to the organization and sign him in.
    const invite = await call<{ link: string }>(host, server.origin, "organization.invitation.create", {
      email: "bob@example.com", role: "member", link: true,
    });
    const token = /#\/join\/([\w-]+)/.exec(invite.link)![1];
    const made = await member.request.post(`${server.origin}/workspace-api/account/create`, {
      data: { token, name: "Bob Builder", password: "correct horse battery staple" },
      headers: { origin: server.origin },
    });
    expect(made.ok(), await made.text()).toBe(true);
    const bobId = ((await (await member.request.get(`${server.origin}/workspace-api/session`)).json()) as { principal: { user: { id: string } } }).principal.user.id;

    // Create a shared Pricing Plan document and wait for Knowledge indexing.
    const plan = await call<{ id: string }>(host, server.origin, "office.document.create", {
      kind: "doc", name: "Pricing Plan", text: "Starter plan pricing is 29 dollars per seat.",
    });
    await call(host, server.origin, "drive.access.grant", { id: plan.id, subject: { kind: "user", id: bobId }, role: "viewer" });
    await expect.poll(async () => (await call<{ passages: unknown[] }>(member, server.origin, "knowledge.search", { query: "pricing" })).passages.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);

    // Create the meeting, appoint Mochi, and join as both Ada and Bob.
    const { meeting } = await call<{ meeting: { id: string; code: string; link: string } }>(host, server.origin, "meet.meeting.create", {
      title: "Pricing Sync", invitees: [bobId], files: [plan.id],
    });
    await call(host, server.origin, "meet.agent.appoint", { meeting: meeting.id });

    await host.goto(new URL(meeting.link, server.origin).href);
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.locator('[data-kind="agent"][data-testid="tile"]')).toBeVisible({ timeout: 30_000 });

    await member.goto(new URL(meeting.link, server.origin).href);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.locator('[data-kind="agent"][data-testid="tile"]')).toBeVisible({ timeout: 30_000 });

    // Both open the Sources side panel.
    await host.getByRole("button", { name: "Sources", exact: true }).click();
    await expect(host.getByTestId("sources-panel")).toBeVisible();
    await member.getByRole("button", { name: "Sources", exact: true }).click();
    await expect(member.getByTestId("sources-panel")).toBeVisible();

    // 1. Public cited Q&A (HAT-47 / HAT-48): Bob asks about pricing -> both Bob and Ada see the citation with link!
    await scriptChat([
      { text: JSON.stringify({ status: "answered", answer: "According to Pricing Plan, starter pricing is 29 dollars per seat.", used: [1] }) },
    ]);
    await member.getByPlaceholder("Ask the meeting agent…").fill("What does the plan say about pricing?");
    await member.getByRole("button", { name: "Ask", exact: true }).click();

    await expect(member.getByTestId("sources-public")).toContainText("29 dollars per seat", { timeout: 15_000 });
    const memberLink = member.getByTestId("sources-public").getByRole("link", { name: "Pricing Plan" }).first();
    await expect(memberLink).toBeVisible();
    await expect(memberLink).toHaveAttribute("href", new RegExp(`#/file/${plan.id}`));
    // Live update reaches Ada's Sources panel too!
    await expect(host.getByTestId("sources-public")).toContainText("29 dollars per seat", { timeout: 15_000 });
    await expect(host.getByTestId("sources-public").getByRole("link", { name: "Pricing Plan" }).first()).toBeVisible();

    // 2. Unanswered question -> "Note for minutes" adds it to Open questions for both participants (HAT-49).
    await scriptChat([{ text: JSON.stringify({ status: "unknown", answer: "", used: [] }) }]);
    await member.getByPlaceholder("Ask the meeting agent…").fill("Zorgon telemetry?");
    await member.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(member.getByTestId("sources-public")).toContainText("No source found", { timeout: 15_000 });
    await member.getByRole("button", { name: "Note for minutes" }).click();
    await expect(member.getByTestId("sources-open-questions")).toContainText("Zorgon telemetry?", { timeout: 15_000 });
    await expect(host.getByTestId("sources-open-questions")).toContainText("Zorgon telemetry?", { timeout: 15_000 });

    // 3. Private answer (HAT-50): Bob switches to "Private (only you)" -> visible ONLY to Bob, NEVER to Ada!
    await scriptChat([
      { text: JSON.stringify({ status: "answered", answer: "Private note from Pricing Plan: starter is 29 dollars.", used: [1] }) },
    ]);
    await member.getByRole("radio", { name: /Private/i }).click();
    await expect(member.getByRole("link", { name: /Ask your own agent/i })).toBeVisible();
    await member.getByPlaceholder("Ask the agent in private…").fill("Private pricing check?");
    await member.getByRole("button", { name: "Ask", exact: true }).click();

    await expect(member.getByTestId("sources-private")).toContainText("Private note from Pricing Plan", { timeout: 15_000 });
    await expect(host.getByTestId("sources-private")).toHaveCount(0);
    await expect(host.getByTestId("sources-panel")).not.toContainText("Private note from Pricing Plan");

    // Measure desktop (1440×900) layout for docs/ui/meet.md.
    const desktopPanel = (await member.locator(".mc-panel").boundingBox())!;
    const desktopCard = (await member.getByTestId("source-answer").first().boundingBox())!;
    const desktopAsk = (await member.getByTestId("sources-ask-form").boundingBox())!;
    console.log("Sources panel desktop 1440×900 CSS px:", {
      panel: `${Math.round(desktopPanel.width)}×${Math.round(desktopPanel.height)}`,
      askForm: `${Math.round(desktopAsk.width)}×${Math.round(desktopAsk.height)}`,
      answerCard: `${Math.round(desktopCard.width)}×${Math.round(desktopCard.height)}`,
    });
    expect(Math.round(desktopPanel.width)).toBe(360);
    expect(desktopPanel.x + desktopPanel.width).toBeLessThanOrEqual(1440);
    await info.attach("sources-panel-desktop", { body: await member.screenshot(), contentType: "image/png" });

    // Check In-call messages shows Mochi's AI mark (HAT-48).
    await member.getByRole("button", { name: "In-call messages", exact: true }).click({ timeout: 10_000 });
    const agentChatRow = member.locator('.mm-list li[data-by-agent="true"]').first();
    await expect(agentChatRow).toBeVisible({ timeout: 10_000 });
    await expect(agentChatRow.locator(".mh-mark")).toHaveText("AI", { timeout: 10_000 });

    // Measure phone width (390×844) layout for docs/ui/meet.md — rejoin at phone width, open Sources, verify persisted answers & no horizontal overflow!
    await member.goto("about:blank");
    await member.setViewportSize({ width: 390, height: 844 });
    await member.goto(new URL(meeting.link, server.origin).href);
    await member.getByRole("button", { name: "Join now" }).click();
    await expect(member.locator('[data-kind="agent"][data-testid="tile"]')).toBeVisible({ timeout: 30_000 });
    await member.getByRole("button", { name: "Sources", exact: true }).click({ timeout: 10_000 });
    await expect(member.getByTestId("sources-panel")).toBeVisible({ timeout: 10_000 });
    await expect(member.getByTestId("sources-public")).toContainText("29 dollars per seat", { timeout: 10_000 });
    await expect(member.getByTestId("sources-private")).toContainText("Private note from Pricing Plan", { timeout: 10_000 });
    const phonePanel = (await member.locator(".mc-panel").boundingBox())!;
    const phoneAsk = (await member.getByTestId("sources-ask-form").boundingBox())!;
    const phoneCard = (await member.getByTestId("source-answer").first().boundingBox())!;
    const phoneOverflow = await member.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    console.log("Sources panel phone 390×844 CSS px:", {
      panel: `${Math.round(phonePanel.width)}×${Math.round(phonePanel.height)}`,
      askForm: `${Math.round(phoneAsk.width)}×${Math.round(phoneAsk.height)}`,
      answerCard: `${Math.round(phoneCard.width)}×${Math.round(phoneCard.height)}`,
      overflow: phoneOverflow,
    });
    expect(Math.round(phonePanel.width)).toBeLessThanOrEqual(390);
    expect(phoneOverflow).toBe(false);
    await info.attach("sources-panel-phone", { body: await member.screenshot(), contentType: "image/png" });
  } finally {
    await hostContext.close().catch(() => {});
    await memberContext.close().catch(() => {});
    await server.stop().catch(() => {});
    await stub.close().catch(() => {});
    for (const close of closing) await close();
  }
});
