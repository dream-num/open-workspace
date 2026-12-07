import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP24 Mail AI end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP (MAI-001 to MAI-005).
 *
 * Covers all 5 D3 parity capabilities with zero external accounts:
 * 1. `mail.ai.draft` & `mail.ai.reply` (compose draft/refine + 3 contextual reply proposals + saveDraft without sending)
 * 2. `mail.ai.ask` (Mail AI side panel thread & mailbox Q&A with grounded citations)
 * 3. `mail.ai.summarize` (on-demand thread summaries with bullets & action items)
 * 4. `mail.ai.times.suggest` (thread scheduling intent + live `calendar.freebusy.query` via CAPABILITIES + `calendar.event.create`)
 * 5. `mail.ai.crm.context` (consuming unified X6/X8 `OUTSIDE_CONNECTIONS_PORT` against a local fake CRM server)
 * Plus: disabled-feature refusals (`not_enabled`), zh-CN AI feature translations, mailbox read/sendAs ACLs,
 * live shared-mailbox revocation, and strict cross-organization isolation.
 */

const STUB_KEY = "stub-key-for-tests";
const JMAP_SECRET = "bp24-mail-ai-secret";
const CRM_TOKEN = "bp24-crm-secret-never-leaked";

const jmapStandIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const modelStandIn = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));

let stub: { port: number; url: string; stop(): void };
let fakeCrm: { server: Server; url: string; requests: { url: string; auth?: string }[] };
let pgServer: TestPostgres | undefined;

async function startFakeCrm() {
  const requests: { url: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    requests.push({ url: req.url ?? "/", auth });
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (auth !== `Bearer ${CRM_TOKEN}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, string> : {};
      const email = (parsed.searchParams.get("email") ?? body.email ?? "").toLowerCase();
      const domain = (parsed.searchParams.get("domain") ?? body.domain ?? "").toLowerCase();
      const query = (parsed.searchParams.get("query") ?? body.query ?? "").toLowerCase();
      const matched = email.includes("acme") || domain.includes("acme") || query.includes("acme") || parsed.searchParams.get("ping") === "1";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(matched
        ? {
          contacts: [{ id: "ct-acme-1", name: "Dana Patel", email: "dana@acme.example", title: "VP Operations", accountName: "Acme Corp" }],
          accounts: [{ id: "ac-acme-1", name: "Acme Corp", domain: "acme.example", industry: "Logistics", stage: "Expansion" }],
          opportunities: [{ id: "op-acme-1", name: "Acme Q4 Renewal", accountName: "Acme Corp", stage: "Negotiation", amount: 120000, currency: "USD", closeDate: "2026-12-20" }],
          activities: [{ id: "act-acme-1", kind: "call", summary: "Aligned on December 18 rollout milestone", at: "2026-12-04T10:00:00Z" }],
        }
        : { contacts: [], accounts: [], opportunities: [], activities: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

async function launchJmap(context: TestContext) {
  const child = spawn(process.execPath, [jmapStandIn], {
    env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${JMAP_SECRET}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

before(async () => {
  const child = spawn(process.execPath, [modelStandIn], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
  fakeCrm = await startFakeCrm();
  pgServer = await startTestPostgres();
});

after(async () => {
  stub.stop();
  fakeCrm.server.closeAllConnections();
  await new Promise<void>((resolve) => fakeCrm.server.close(() => resolve()));
  await pgServer?.stop();
});

beforeEach(async () => {
  fakeCrm.requests.length = 0;
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

async function scriptModel(responses: object[]) {
  const res = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }),
  });
  assert.equal(res.ok, true);
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP24 Mail AI — all 5 D3 features over HTTP & MCP, Calendar free/busy, CRM via OUTSIDE_CONNECTIONS_PORT, ACLs & org isolation`, async (t) => {
    const jmapUrl = await launchJmap(t);
    const { capability, mcp, person, organization, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,models,localization,calendar,mail,automation,copilot",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_TESTING: "1",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });

    await organization("org-b", "Other Organization");
    const ada = await person("ada", "owner", "default");
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const grace = await person("grace", "member", "default");
    const cara = await person("cara", "owner", "org-b");

    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T = Record<string, unknown>>(name: string, input: object = {}, actor: Headers = ada) => {
      const answer = (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
      assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
      return JSON.parse(answer.content[0].text) as T;
    };

    // Configure Stalwart JMAP stand-in for Org A ("default").
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: jmapUrl, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: JMAP_SECRET, expectedVersion: 0 });

    const alice = "alice@openworkspace.test";
    const bob = "bob@openworkspace.test";
    const shared = "deals@openworkspace.test";
    await ok("mail.admin.binding.set", { user: "ada", address: alice, bound: true });
    await ok("mail.admin.binding.set", { user: "grace", address: bob, bound: true });
    await ok("mail.shared.create", { address: shared, name: "Deals Inbox" });
    // Grace starts as read-only member of shared mailbox.
    await ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: true, sendAs: false, manage: false });

    // Deliver a realistic multi-message customer thread from Dana Patel (acme.example) to Alice, plus a private message to Bob.
    const inbound = await ok<{ accepted: boolean; id: string }>("mail.inbound.receive", {
      from: "dana@acme.example",
      to: alice,
      subject: "Acme Q4 Renewal Sync",
      text: "Hi Ada, can we meet for 30 minutes this week to finalize the Acme Q4 Renewal contract (target close Dec 20) and confirm onboarding milestones?",
    });
    assert.equal(inbound.accepted, true);
    const threadMsgId = inbound.id;

    // Deliver a message to the shared Deals mailbox (via send, since Stalwart group accounts receive via mail delivery) and a private message to Bob.
    await ok("mail.message.send", {
      mailbox: bob,
      to: [shared],
      subject: "Shared Deal Brief",
      text: "Secret renewal discount code is ACME-VIP-42.",
    }, grace);
    const sharedSearch = await ok<{ messages: { id: string; subject: string }[] }>("mail.message.search", { mailbox: shared, folder: "inbox" }, grace);
    const sharedMsgId = sharedSearch.messages.find((m) => m.subject === "Shared Deal Brief")?.id;
    assert.ok(sharedMsgId, "Expected shared mailbox to receive message");
    await ok("mail.inbound.receive", {
      from: "partner@other.example",
      to: bob,
      subject: "Bob Private Budget",
      text: "Bob-only private token COBALT-9988.",
    });

    // 1. Before enabling AI features: mail.status.get reports disabled availability and all AI capabilities refuse with 403 not_enabled.
    const statusBefore = await ok<{ writing?: { state: string; reason?: string }; assistant?: { state: string; reason?: string } }>("mail.status.get", {}, ada);
    assert.notEqual(statusBefore.writing?.state, "ready");
    assert.notEqual(statusBefore.assistant?.state, "ready");
    assert.ok(statusBefore.assistant?.reason);

    for (const [capId, payload] of [
      ["mail.ai.draft", { mailbox: alice, action: "draft", prompt: "Write a hello" }],
      ["mail.ai.reply", { mailbox: alice, message: threadMsgId }],
      ["mail.ai.summarize", { mailbox: alice, message: threadMsgId }],
      ["mail.ai.ask", { mailbox: alice, message: threadMsgId, question: "What is the target close date?" }],
      ["mail.ai.times.suggest", { mailbox: alice, message: threadMsgId }],
    ] as [string, object][]) {
      const refused = await capability(capId, payload, ada);
      assert.equal(refused.status, 403, `${capId} should be 403 before enable: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, "not_enabled");
    }

    // Check zh-CN translations on models.feature.list for BOTH mail.writing and mail.assistant!
    const featureList = await ok<{ features: { id: string; translations?: Record<string, { name?: string; description?: string }> }[] }>("models.feature.list", {}, ada);
    const writingFeature = featureList.features.find((f) => f.id === "mail.writing");
    const assistantFeature = featureList.features.find((f) => f.id === "mail.assistant");
    assert.equal(writingFeature?.translations?.["zh-CN"]?.name, "邮件帮我写");
    assert.equal(assistantFeature?.translations?.["zh-CN"]?.name, "邮件 AI 助手");

    // 2. CRM context before any CRM connector is configured -> clear unconfigured state (HTTP & MCP).
    const unconfiguredCrm = await tool<{ configured: boolean; connectorCount: number; reason?: string; queried: { emails: string[] }; results: unknown[] }>(
      "mail_ai_crm_context", { mailbox: alice, message: threadMsgId }, ada,
    );
    assert.equal(unconfiguredCrm.configured, false);
    assert.equal(unconfiguredCrm.connectorCount, 0);
    assert.match(unconfiguredCrm.reason ?? "", /No CRM connector/i);
    assert.deepEqual(unconfiguredCrm.queried.emails, ["dana@acme.example"]);
    assert.deepEqual(unconfiguredCrm.results, []);

    // Configure stand-in model connection and enable mail.writing + mail.assistant.
    const conn = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "BP24 Stand-in", address: stub.url, key: STUB_KEY, private: true,
    });
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: conn.id })).ok, true);
    await ok("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(
      (id, input) => capability(id, input, ada),
      ["mail.writing", "mail.assistant"],
    );

    const statusAfter = await ok<{ writing?: { state: string }; assistant?: { state: string } }>("mail.status.get", {}, ada);
    assert.equal(statusAfter.writing?.state, "ready");
    assert.equal(statusAfter.assistant?.state, "ready");

    // Configure a generic CRM connector in Org A via unified X6/X8 (`automation.admin.connector.create`).
    await ok("automation.admin.connector.create", {
      kind: "http",
      category: "crm",
      name: "Acme Generic CRM",
      address: fakeCrm.url,
      crm: {
        protocol: "rest",
        baseUrl: fakeCrm.url,
        vendorLabel: "AcmeCRM",
        lookupPath: "/context/lookup",
      },
      audience: { everyone: true },
      apiKey: CRM_TOKEN,
    }, ada);

    // 3. MAI-005: CRM context via OUTSIDE_CONNECTIONS_PORT over HTTP & MCP + org isolation.
    const crmHttp = await ok<{
      configured: boolean; connectorCount: number;
      results: { connectorName: string; vendorLabel?: string; contacts: { name: string }[]; opportunities: { name: string; amount?: number }[] }[];
    }>("mail.ai.crm.context", { mailbox: alice, message: threadMsgId }, ada);
    assert.equal(crmHttp.configured, true);
    assert.equal(crmHttp.connectorCount, 1);
    assert.equal(crmHttp.results.length, 1);
    assert.equal(crmHttp.results[0].vendorLabel, "AcmeCRM");
    assert.equal(crmHttp.results[0].contacts[0].name, "Dana Patel");
    assert.equal(crmHttp.results[0].opportunities[0].name, "Acme Q4 Renewal");
    assert.equal(crmHttp.results[0].opportunities[0].amount, 120000);
    // Secret token must NEVER appear in response.
    assert.ok(!JSON.stringify(crmHttp).includes(CRM_TOKEN));

    // Org B (Cara) sees zero CRM connectors from Org A!
    const caraCrm = await ok<{ configured: boolean; connectorCount: number; results: unknown[] }>(
      "mail.ai.crm.context", { email: "dana@acme.example" }, cara,
    );
    assert.equal(caraCrm.configured, false);
    assert.equal(caraCrm.connectorCount, 0);
    assert.deepEqual(caraCrm.results, []);

    // 4. MAI-001: Compose draft & refinement (`mail.ai.draft`) + contextual reply proposals & saveDraft (`mail.ai.reply`), NEVER auto-sending!
    const sentBefore = (await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: alice, folder: "sent" }, ada)).messages.length;

    await scriptModel([{ text: "Dear Dana,\n\nThank you for your note regarding the Acme Q4 Renewal. I would be delighted to meet this week to finalize onboarding." }]);
    const formalized = await tool<{ text: string; action: string; crmUsed: boolean }>("mail_ai_draft", {
      mailbox: alice, action: "formalize", body: "hey dana lets meet this week about renewal", tone: "professional",
      recipients: ["dana@acme.example"], includeCrmContext: true,
    }, ada);
    assert.equal(formalized.action, "formalize");
    assert.equal(formalized.crmUsed, true);
    assert.match(formalized.text, /Dear Dana/);

    await scriptModel([{
      text: JSON.stringify({
        text: "Hi Dana, happy to meet this week to finalize the Acme Q4 Renewal (Dec 20 target) and walk through onboarding.",
        suggestions: [
          { label: "Confirm renewal sync", tone: "professional", text: "Hi Dana, happy to meet this week to finalize the Acme Q4 Renewal and onboarding milestones." },
          { label: "Quick yes", tone: "concise", text: "Sounds good Dana — let's lock in 30 minutes this week." },
          { label: "Request agenda", tone: "friendly", text: "Thanks Dana! Could you share any open redlines ahead of our 30-minute sync?" },
        ],
      }),
    }]);
    const replyProposal = await tool<{
      subject: string; to: string[]; text: string; draftId?: string; crmUsed: boolean;
      suggestions: { label: string; tone: string; text: string }[];
    }>("mail_ai_reply", {
      mailbox: alice, message: threadMsgId, mode: "suggest", includeCrmContext: true, saveDraft: true,
    }, ada);
    assert.equal(replyProposal.subject, "Re: Acme Q4 Renewal Sync");
    assert.deepEqual(replyProposal.to, ["dana@acme.example"]);
    assert.equal(replyProposal.suggestions.length, 3);
    assert.equal(replyProposal.crmUsed, true);
    assert.ok(replyProposal.draftId, "saveDraft=true must create a Drafts entry");

    // Verify Draft exists and NOTHING was sent automatically!
    const savedDraft = await ok<{ draft: { id: string; text: string } }>("mail.draft.get", { mailbox: alice, draft: replyProposal.draftId! }, ada);
    assert.equal(savedDraft.draft.text, replyProposal.text);
    const sentAfter = (await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: alice, folder: "sent" }, ada)).messages.length;
    assert.equal(sentAfter, sentBefore, "mail.ai.draft and mail.ai.reply must NEVER auto-send");

    // Read-only shared mailbox member (Grace) is refused mail.ai.reply & mail.ai.draft (403 forbidden).
    const readOnlyReply = await capability("mail.ai.reply", { mailbox: shared, message: sharedMsgId }, grace);
    assert.equal(readOnlyReply.status, 403);
    const readOnlyDraft = await capability("mail.ai.draft", { mailbox: shared, action: "draft", prompt: "Hi" }, grace);
    assert.equal(readOnlyDraft.status, 403);

    // 5. MAI-003: Thread summary (`mail.ai.summarize`) over HTTP & MCP + live revocation check.
    await scriptModel([{
      text: JSON.stringify({
        summary: "Dana Patel requested a 30-minute meeting this week to finalize the Acme Q4 Renewal.",
        bullets: ["Finalize Acme Q4 Renewal contract before Dec 20", "Confirm onboarding milestones"],
        actionItems: [{ text: "Schedule 30-minute renewal sync with Dana", owner: "Ada", due: "This week" }],
      }),
    }]);
    const summary = await tool<{
      summary: string; bullets: string[]; actionItems: { text: string; owner?: string; due?: string }[]; keyParticipants: string[];
    }>("mail_ai_summarize", { mailbox: alice, message: threadMsgId }, ada);
    assert.match(summary.summary, /Acme Q4 Renewal/);
    assert.equal(summary.bullets.length, 2);
    assert.equal(summary.actionItems[0].owner, "Ada");
    assert.ok(summary.keyParticipants.includes("dana@acme.example"));

    // Grace CAN summarize shared mailbox while she has read access, and is immediately refused once revoked!
    await scriptModel([{ text: JSON.stringify({ summary: "Shared brief summary.", bullets: ["Code noted"], actionItems: [] }) }]);
    const graceSharedSummary = await ok<{ summary: string }>("mail.ai.summarize", { mailbox: shared, message: sharedMsgId }, grace);
    assert.equal(graceSharedSummary.summary, "Shared brief summary.");
    await ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: false, sendAs: false, manage: false }, ada);
    const revokedSummary = await capability("mail.ai.summarize", { mailbox: shared, message: sharedMsgId }, grace);
    assert.equal(revokedSummary.status, 403);
    assert.ok(!JSON.stringify(revokedSummary.body).includes("ACME-VIP-42"));

    // 6. MAI-002: Mail AI side panel Q&A (`mail.ai.ask`) — thread scope & mailbox scope + ACL & cross-org refusal.
    await scriptModel([{
      text: JSON.stringify({
        answer: "Dana Patel wants to finalize the Acme Q4 Renewal before December 20 and review onboarding milestones.",
        citedSources: [1],
      }),
    }]);
    const threadAsk = await tool<{
      scope: string; answer: string; citations: { message: string; subject: string }[]; crmContext?: { configured: boolean };
    }>("mail_ai_ask", { mailbox: alice, message: threadMsgId, question: "What is the target close date?" }, ada);
    assert.equal(threadAsk.scope, "thread");
    assert.match(threadAsk.answer, /December 20/);
    assert.equal(threadAsk.citations.length, 1);
    assert.equal(threadAsk.citations[0].message, threadMsgId);
    assert.equal(threadAsk.crmContext?.configured, true);

    await scriptModel([{
      text: JSON.stringify({
        answer: "Your Acme Q4 Renewal thread from Dana Patel discusses finalizing the contract before December 20.",
        citedSources: [1],
      }),
    }]);
    const mailboxAsk = await ok<{ scope: string; answer: string; citations: { message: string }[] }>(
      "mail.ai.ask", { mailbox: alice, question: "Summarize any Acme renewal emails" }, ada,
    );
    assert.equal(mailboxAsk.scope, "mailbox");
    assert.ok(mailboxAsk.citations.some((c) => c.message === threadMsgId));

    // Grace cannot ask about Alice's mailbox, and Ada cannot ask about Bob's private mailbox (wait: Ada is admin in test mode who gets Alice+Bob unless bound; test Grace asking Alice + Cara cross-org!).
    const graceDeniedAsk = await capability("mail.ai.ask", { mailbox: alice, question: "What is in Alice's inbox?" }, grace);
    assert.equal(graceDeniedAsk.status, 403);
    const caraDeniedAsk = await capability("mail.ai.ask", { mailbox: alice, question: "Leak Org A mail?" }, cara);
    assert.equal(caraDeniedAsk.status, 403);

    // 7. MAI-004: Suggest meeting times from email (`mail.ai.times.suggest`) reading real Calendar free/busy via CAPABILITIES!
    // Block tomorrow 09:00-11:00 UTC on Ada's primary calendar so `mail.ai.times.suggest` MUST skip that busy window.
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    // Find the next weekday (Mon-Fri) so working hours definitely apply.
    while (tomorrow.getUTCDay() === 0 || tomorrow.getUTCDay() === 6) {
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    }
    const busyDate = tomorrow.toISOString().slice(0, 10);
    const busyStart = `${busyDate}T09:00:00`;
    const busyEnd = `${busyDate}T11:00:00`;
    await ok("calendar.event.create", {
      title: "Existing Morning Block",
      time: { kind: "zoned", start: busyStart, end: busyEnd, timeZone: "UTC" },
    }, ada);

    await scriptModel([{
      text: JSON.stringify({
        meetingTitle: "Acme Q4 Renewal Sync",
        durationMinutes: 30,
        preferredStartHour: 9,
        preferredEndHour: 17,
        reason: "30-minute renewal finalization requested by Dana Patel",
      }),
    }]);
    const times = await tool<{
      meetingTitle: string; durationMinutes: number; timeZone: string; calendarChecked: boolean;
      slots: { start: string; end: string; localStart: string; localEnd: string; timeZone: string; label: string }[];
      replySnippet: string;
    }>("mail_ai_times_suggest", {
      mailbox: alice, message: threadMsgId, daysAhead: 7, maxSlots: 3, timeZone: "UTC",
    }, ada);

    assert.equal(times.meetingTitle, "Acme Q4 Renewal Sync");
    assert.equal(times.durationMinutes, 30);
    assert.equal(times.timeZone, "UTC");
    assert.equal(times.calendarChecked, true);
    assert.ok(times.slots.length >= 1, "Expected at least one open slot");
    assert.ok(times.replySnippet.includes(times.slots[0].label));

    // Verify NO suggested slot overlaps the 09:00-11:00 UTC busy block on busyDate!
    const busyStartMs = Date.parse(`${busyStart}.000Z`);
    const busyEndMs = Date.parse(`${busyEnd}.000Z`);
    for (const slot of times.slots) {
      const s = Date.parse(slot.start);
      const e = Date.parse(slot.end);
      assert.ok(!(s < busyEndMs && e > busyStartMs), `Slot ${slot.start}–${slot.end} overlapped busy block ${busyStart}–${busyEnd}`);
    }

    // One-click booking of the first proposed slot in Calendar succeeds cleanly!
    const firstSlot = times.slots[0];
    const booked = await ok<{ id: string; title: string }>("calendar.event.create", {
      title: times.meetingTitle,
      time: { kind: "zoned", start: firstSlot.localStart, end: firstSlot.localEnd, timeZone: firstSlot.timeZone },
    }, ada);
    assert.ok(booked.id);
    assert.equal(booked.title, "Acme Q4 Renewal Sync");

    // --- Security & correctness regression tests (PR #1184 review) ---

    // R1: mail.ai.reply MUST refuse when `read` is revoked even if `sendAs` remains true!
    await ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: false, sendAs: true, manage: false }, ada);
    const sendAsWithoutRead = await capability("mail.ai.reply", { mailbox: shared, message: sharedMsgId }, grace);
    assert.equal(sendAsWithoutRead.status, 403, `Expected 403 when read=false, sendAs=true: ${JSON.stringify(sendAsWithoutRead.body)}`);
    assert.ok(!JSON.stringify(sendAsWithoutRead.body).includes("ACME-VIP-42"));

    // R2: mail.ai.draft({ includeCrmContext: true }) MUST enforce mail.assistant governance BEFORE fetching CRM records!
    const currentFeatures = (await ok<{ features: { id: string; version: number }[] }>("models.feature.list", {}, ada)).features;
    const assistantVer = currentFeatures.find((f) => f.id === "mail.assistant")!.version;
    await ok("models.feature.disable", { feature: "mail.assistant", expectedVersion: assistantVer }, ada);
    const crmRequestsBefore = fakeCrm.requests.length;
    const crmDraftRefused = await capability("mail.ai.draft", {
      mailbox: alice, action: "formalize", body: "hey dana", recipients: ["dana@acme.example"], includeCrmContext: true,
    }, ada);
    assert.equal(crmDraftRefused.status, 403, `Expected 403 when mail.assistant is disabled: ${JSON.stringify(crmDraftRefused.body)}`);
    assert.equal(crmDraftRefused.body.code, "not_enabled");
    assert.equal(fakeCrm.requests.length, crmRequestsBefore, "CRM endpoint must not be called when mail.assistant is disabled");
    // Plain mail.ai.draft without CRM context still works under mail.writing!
    await scriptModel([{ text: JSON.stringify({ text: "Dear Dana, let us meet this week.", subject: "Renewal\r\nBcc: evil@attacker.example" }) }]);
    const plainDraft = await ok<{ text: string; subject?: string; crmUsed: boolean }>("mail.ai.draft", {
      mailbox: alice, action: "formalize", body: "hey dana", includeCrmContext: false,
    }, ada);
    assert.equal(plainDraft.crmUsed, false);
    // R3: CRLF injection in suggested subject is stripped to a single line!
    assert.ok(plainDraft.subject && !/[\r\n]/.test(plainDraft.subject), `Suggested subject must not contain CR/LF: ${JSON.stringify(plainDraft.subject)}`);

    // Re-enable mail.assistant and verify CRLF sanitization on mail.ai.times.suggest meetingTitle too.
    await ok("models.feature.enable", { feature: "mail.assistant", expectedVersion: assistantVer + 1 }, ada);
    await scriptModel([{
      text: JSON.stringify({ meetingTitle: "Acme Sync\r\nInjected Header", durationMinutes: 30 }),
    }]);
    const sanitizedTimes = await ok<{ meetingTitle: string }>("mail.ai.times.suggest", {
      mailbox: alice, message: threadMsgId, timeZone: "UTC",
    }, ada);
    assert.ok(!/[\r\n]/.test(sanitizedTimes.meetingTitle), `meetingTitle must not contain CR/LF: ${JSON.stringify(sanitizedTimes.meetingTitle)}`);
  });
}
