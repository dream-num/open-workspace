import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { OUTSIDE_CONNECTIONS_PORT, type OutsideConnectionsService } from "@open-workspace/server-core/outside-connections";
import { copilotScenario as onBothDatabases } from "./copilot-testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP29: Copilot and workspace connectors (COP-BP-001 to COP-BP-009, COP-BP-AT-01 to COP-BP-AT-09).
 *
 * Exercises all BP29 capabilities over HTTP and MCP on BOTH SQLite and PostgreSQL with:
 * - Deterministic local fake CRM HTTP server (generic REST + webhook, never Salesforce-only)
 * - Deterministic local fake GitHub API server + 100% local uploaded code folder
 * - Deterministic stand-in model server (`tests/support/model-stub.mjs`: chat, speech/TTS, image)
 * - Strict SSRF protection, zero secret leakage, live Drive permission enforcement, and cross-organization isolation.
 */

const STUB_KEY = "stub-key-for-tests";
const CRM_TOKEN = "crm-secret-token-never-leaked";
const GITHUB_TOKEN = "ghp_fake_token_never_leaked";

let stub: { port: number; url: string; stop(): void };
let fakeCrm: { server: Server; url: string; requests: { method: string; url: string; auth?: string }[] };
let fakeGithub: { server: Server; url: string; requests: { url: string; auth?: string }[] };

async function startFakeCrm() {
  const requests: { method: string; url: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", auth });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (auth !== `Bearer ${CRM_TOKEN}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, string> : {};
      const email = parsed.searchParams.get("email") ?? body.email ?? "";
      const query = (parsed.searchParams.get("query") ?? body.query ?? "").toLowerCase();
      const matched = !email || email.includes("acme") || query.includes("acme") || parsed.searchParams.get("ping") === "1";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(matched
        ? {
          contacts: [{ id: "ct-1", name: "Dana Patel", email: "dana@acme.example", title: "VP Operations", accountName: "Acme Corp" }],
          accounts: [{ id: "ac-1", name: "Acme Corp", domain: "acme.example", industry: "Manufacturing", stage: "Expansion" }],
          opportunities: [{ id: "op-1", name: "Acme Q4 Renewal", accountName: "Acme Corp", stage: "Negotiation", amount: 120000, currency: "USD" }],
          activities: [{ id: "act-1", kind: "call", summary: "Reviewed Q4 deployment timeline", at: "2026-12-04T10:00:00Z" }],
        }
        : { contacts: [], accounts: [], opportunities: [], activities: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

async function startFakeGithub() {
  const requests: { url: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const urlText = req.url ?? "/";
    requests.push({ url: urlText, auth });
    if (auth !== `Bearer ${GITHUB_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    const parsed = new URL(urlText, "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (parsed.pathname === "/repos/acme/platform") {
      res.end(JSON.stringify({ full_name: "acme/platform", default_branch: "main", private: true }));
      return;
    }
    if (parsed.pathname === "/search/code") {
      res.end(JSON.stringify({
        total_count: 1,
        items: [{
          path: "src/billing/invoice.ts",
          snippet: "export function computeRenewalTotal(seats: number) { return seats * 18; }",
          html_url: "https://github.com/acme/platform/blob/main/src/billing/invoice.ts",
        }],
      }));
      return;
    }
    if (parsed.pathname === "/repos/acme/platform/contents/src/billing/invoice.ts") {
      const code = "export function computeRenewalTotal(seats: number) {\n  return seats * 18;\n}\n";
      res.end(JSON.stringify({
        path: "src/billing/invoice.ts",
        encoding: "base64",
        size: Buffer.byteLength(code),
        content: Buffer.from(code, "utf8").toString("base64"),
        html_url: "https://github.com/acme/platform/blob/main/src/billing/invoice.ts",
      }));
      return;
    }
    res.end(JSON.stringify({ tree: [{ path: "src/billing/invoice.ts", type: "blob", size: 70 }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, requests };
}

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
  fakeCrm = await startFakeCrm();
  fakeGithub = await startFakeGithub();
});

after(async () => {
  stub.stop();
  fakeCrm.server.closeAllConnections();
  fakeGithub.server.closeAllConnections();
  await new Promise<void>((resolve) => fakeCrm.server.close(() => resolve()));
  await new Promise<void>((resolve) => fakeGithub.server.close(() => resolve()));
});

beforeEach(async () => {
  fakeCrm.requests.length = 0;
  fakeGithub.requests.length = 0;
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

async function setupServer(context: TestContext, database: Record<string, string>) {
  let connectorPort: OutsideConnectionsService | undefined;
  const probeModule: ServerModule = {
    manifest: {
      id: "bp29probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [],
      optional: [{ ...OUTSIDE_CONNECTIONS_PORT, lookup: "on-use" }],
      provides: [],
    },
    start(_runtime, services) {
      return {
        capabilities: [],
        status: () => ({ ready: Boolean(services.find(OUTSIDE_CONNECTIONS_PORT)) }),
        close: () => {},
        // Capture lazily once all modules have started
        ...(() => {
          queueMicrotask(() => { connectorPort = services.find(OUTSIDE_CONNECTIONS_PORT); });
          return {};
        })(),
      };
    },
  };
  const harness = await accountsServer(context, {
    ...database,
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
  }, [...installed, probeModule]);
  const callHttp = (id: string, input: object, headers: Headers) => harness.capability(id, input, headers);
  const callMcp = async (name: string, args: object, headers: Headers) => {
    const res = await harness.mcp("tools/call", { name, arguments: args }, headers);
    const parsed = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
    return {
      status: res.status,
      isError: Boolean(parsed.result?.isError || parsed.error),
      text: parsed.result?.content?.[0]?.text ?? JSON.stringify(parsed),
      body: (() => {
        try { return JSON.parse(parsed.result?.content?.[0]?.text ?? "null"); } catch { return parsed.result?.content?.[0]?.text; }
      })(),
    };
  };
  return { ...harness, getConnectorPort: () => connectorPort, callHttp, callMcp };
}

onBothDatabases("BP29: workspace connectors (CRM + uploaded code + fake GitHub), Gems, research reports, daily spoken summaries, decks, images, apps overview and org isolation", async (context, db) => {
  const { database, person, organization, app, getConnectorPort, callHttp, callMcp } = await setupServer(context, db);

  // Org A ("default"): Ada (owner + deployment admin) and Bob (member). Org B ("org-b"): Cara (owner in separate organization).
  await organization("org-b", "Org B");
  const ada = await person("ada", "owner", "default");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const bob = await person("bob", "member", "default");
  const cara = await person("cara", "owner", "org-b");
  const adaMcp = (await app("ada-cli", ada, "read write")).headers;
  const adaCap = (id: string, input: object = {}) => callHttp(id, input, ada);

  // Configure stand-in model provider for chat, speech, and image models.
  const connRes = await adaCap("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: STUB_KEY });
  assert.equal(connRes.status, 200, JSON.stringify(connRes.body));
  const modelConnId = connRes.body.id as string;
  assert.equal((await adaCap("models.connection.test", { id: modelConnId })).body.ok, true);
  assert.equal((await adaCap("models.default.set", { kind: "chat", model: { connection: modelConnId, model: "gpt-4.1" } })).status, 200);
  assert.equal((await adaCap("models.default.set", { kind: "speech", model: { connection: modelConnId, model: "tts-1" } })).status, 200);
  assert.equal((await adaCap("models.default.set", { kind: "image", model: { connection: modelConnId, model: "gpt-image-1" } })).status, 200);

  // Before enabling copilot.images or office.generation, image and deck capabilities are refused with clear reasons.
  const imgOff = await adaCap("copilot.image.generate", { prompt: "A calm mountain lake" });
  assert.equal(imgOff.status, 403, JSON.stringify(imgOff.body));
  const deckOff = await adaCap("copilot.deck.create", { instructions: "Create a 3 slide roadmap" });
  assert.equal(deckOff.status, 403, JSON.stringify(deckOff.body));

  // Turn on Copilot, Speech, Images, and Office generation.
  await turnOnWithDefaults(adaCap, ["copilot.assistant", "copilot.answersAloud", "copilot.images", "office.generation"]);

  // --- COP-BP-AT-01: Generic CRM connector on X6/X8 + OUTSIDE_CONNECTIONS_PORT + SSRF + zero secret exposure ---
  // Legacy parallel copilot.connector.* endpoints are removed (V.1 / ADR 0080).
  assert.equal((await adaCap("copilot.connector.save", {})).status, 404, "Legacy copilot.connector.save must be removed");

  const ssrfBlocked = await adaCap("automation.admin.connector.create", {
    kind: "http", category: "crm", name: "Metadata SSRF", address: "https://169.254.169.254/latest",
    crm: { protocol: "rest", baseUrl: "https://169.254.169.254/latest" },
  });
  assert.equal(ssrfBlocked.status, 400, "SSRF link-local metadata address must be refused");

  const nonHttps = await adaCap("automation.admin.connector.create", {
    kind: "http", category: "crm", name: "Plain HTTP", address: "http://crm.example.com/api",
    crm: { protocol: "rest", baseUrl: "http://crm.example.com/api" },
  });
  assert.equal(nonHttps.status, 400, "Non-HTTPS public CRM address must be refused");

  const savedCrm = await adaCap("automation.admin.connector.create", {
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
  });
  assert.equal(savedCrm.status, 200, JSON.stringify(savedCrm.body));
  const crmId = savedCrm.body.id as string;
  assert.doesNotMatch(JSON.stringify(savedCrm.body), new RegExp(CRM_TOKEN), "Raw secret must never be returned");

  const testedCrm = await adaCap("automation.connector.check", { connector: crmId });
  assert.equal(testedCrm.status, 200, JSON.stringify(testedCrm.body));
  assert.equal(testedCrm.body.reads, 1);

  // Cross-module port verification (`OUTSIDE_CONNECTIONS_PORT`) — how Mail (BP24), Copilot, Chat, Calendar and Docs query CRM.
  const connectorPort = getConnectorPort();
  assert.ok(connectorPort, "OUTSIDE_CONNECTIONS_PORT must be registered in the host for other modules");
  const { results: portLookup, citations: portCitations } = await connectorPort.lookupCrm({
    workspace: "default",
    actor: { kind: "person", id: "bob", name: "bob" },
    scopes: ["read"],
    channel: "http",
    requestId: "bp29-port-check",
  }, { email: "dana@acme.example", userPrompt: "Check dana@acme.example" });
  assert.equal(portLookup.length, 1);
  assert.equal(portLookup[0].contacts[0].email, "dana@acme.example");
  assert.equal(portLookup[0].contacts[0].name, "Dana Patel");
  assert.equal(portLookup[0].opportunities[0].name, "Acme Q4 Renewal");
  assert.equal(portLookup[0].accounts[0].name, "Acme Corp");
  assert.equal(portCitations[0].connectionName, "Acme Generic CRM");
  assert.equal(portCitations[0].operation, "lookup");
  assert.equal(portCitations[0].sentArguments.email, "dana@acme.example");

  // --- COP-BP-AT-02: Uploaded local code folder + Fake GitHub connector ---
  const savedUpload = await adaCap("automation.connector.add", {
    kind: "code", category: "code", name: "Local Billing Folder", code: { sourceType: "upload" },
  });
  assert.equal(savedUpload.status, 200, JSON.stringify(savedUpload.body));
  const uploadId = savedUpload.body.id as string;

  const traversalRefused = await adaCap("automation.connector.code.upload", {
    connectorId: uploadId,
    files: [{ path: "../secrets.env", content: "SECRET=1" }],
  });
  assert.equal(traversalRefused.status, 400, "Path traversal must be rejected");

  const uploaded = await adaCap("automation.connector.code.upload", {
    connectorId: uploadId,
    files: [
      { path: "src/pricing.ts", content: "export const SEAT_PRICE = 18;\nexport function annualCost(seats: number) { return seats * SEAT_PRICE * 12; }\n" },
      { path: "README.md", content: "# Billing Engine\nCalculates Business Plus renewal quotes.\n" },
    ],
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.fileCount, 2);

  const localCodeTest = await adaCap("automation.connector.check", { connector: uploadId });
  assert.equal(localCodeTest.status, 200, JSON.stringify(localCodeTest.body));
  assert.equal(localCodeTest.body.reads, 1);
  const { results: localCodeQuery } = await connectorPort.queryCode({
    workspace: "default",
    actor: { kind: "person", id: "ada", name: "ada" },
    scopes: ["read"],
    channel: "mcp",
    requestId: "bp29-code-local",
  }, { connectionId: uploadId, query: "annualCost", userPrompt: "annualCost" });
  assert.equal(localCodeQuery.length, 1);
  assert.equal(localCodeQuery[0].sourceType, "upload");
  assert.equal(localCodeQuery[0].files[0].path, "src/pricing.ts");

  // GitHub connector against fake GitHub server
  const savedGithub = await adaCap("automation.admin.connector.create", {
    kind: "http",
    category: "code",
    name: "Acme Platform Repo",
    address: fakeGithub.url,
    code: {
      sourceType: "github",
      baseUrl: fakeGithub.url,
      repository: "acme/platform",
      branch: "main",
    },
    audience: { everyone: true },
    apiKey: GITHUB_TOKEN,
  });
  assert.equal(savedGithub.status, 200, JSON.stringify(savedGithub.body));
  const githubId = savedGithub.body.id as string;
  assert.doesNotMatch(JSON.stringify(savedGithub.body), new RegExp(GITHUB_TOKEN));
  assert.equal((await adaCap("automation.connector.check", { connector: githubId })).body.reads, 1);
  const { results: ghSearch } = await connectorPort.queryCode({
    workspace: "default",
    actor: { kind: "person", id: "ada", name: "ada" },
    scopes: ["read"],
    channel: "http",
    requestId: "bp29-gh-search",
  }, { connectionId: githubId, query: "computeRenewalTotal", userPrompt: "computeRenewalTotal" });
  assert.equal(ghSearch[0].files[0].path, "src/billing/invoice.ts");
  const { results: ghFile } = await connectorPort.queryCode({
    workspace: "default",
    actor: { kind: "person", id: "ada", name: "ada" },
    scopes: ["read"],
    channel: "mcp",
    requestId: "bp29-gh-file",
  }, { connectionId: githubId, path: "src/billing/invoice.ts", userPrompt: "src/billing/invoice.ts" });
  assert.match(ghFile[0].files[0].excerpt, /computeRenewalTotal/);

  // --- COP-BP-AT-03: Reusable specialist assistants (Gems) + strict live file permissions ---
  const privateDoc = await adaCap("office.document.create", {
    kind: "doc", name: "Ada Private Renewal Notes", text: "# Renewal Notes\nAcme renewal target is $120,000 with Q4 rollout.",
  });
  assert.equal(privateDoc.status, 200, JSON.stringify(privateDoc.body));
  const privateDocId = privateDoc.body.id as string;

  const personalGem = await adaCap("copilot.gem.create", {
    name: "Deal Desk Specialist",
    description: "Reviews enterprise renewals",
    instructions: "Always cite the Drive document and CRM opportunity figures.",
    scope: "personal",
    sourceFiles: [privateDocId],
    connectorIds: [crmId],
  });
  assert.equal(personalGem.status, 200, JSON.stringify(personalGem.body));
  const personalGemId = personalGem.body.gem.id as string;

  const orgGem = await adaCap("copilot.gem.create", {
    name: "Org Launch Reviewer",
    description: "Shared org specialist",
    instructions: "Check attached launch docs.",
    scope: "organization",
    sourceFiles: [privateDocId],
  });
  assert.equal(orgGem.status, 200, JSON.stringify(orgGem.body));
  const orgGemId = orgGem.body.gem.id as string;

  // Ada runs her Gem over HTTP and MCP.
  const gemRunHttp = await adaCap("copilot.gem.run", { id: personalGemId, prompt: "Summarize the Acme renewal status." });
  assert.equal(gemRunHttp.status, 200, JSON.stringify(gemRunHttp.body));
  assert.ok(gemRunHttp.body.answer.length > 0);
  assert.ok(gemRunHttp.body.sourcesUsed.includes(`drive:${privateDocId}`));
  assert.ok(gemRunHttp.body.sourcesUsed.includes(`crm:${crmId}`));

  const gemRunMcp = await callMcp("copilot_gem_run", { id: personalGemId, prompt: "What is the deal stage?" }, adaMcp);
  assert.equal(gemRunMcp.isError, false, gemRunMcp.text);
  assert.equal(gemRunMcp.body.gemId, personalGemId);

  // Bob cannot see Ada's personal Gem and is REFUSED when running Org Gem attached to Ada's private file!
  const bobPersonalGet = await callHttp("copilot.gem.get", { id: personalGemId }, bob);
  assert.equal(bobPersonalGet.status, 404);
  const bobOrgRun = await callHttp("copilot.gem.run", { id: orgGemId, prompt: "Read the notes" }, bob);
  assert.equal(bobOrgRun.status, 403, "Caller without Drive read permission on an attached source must be refused before model call");

  // --- COP-BP-AT-04: Produce research reports + export to Drive Doc ---
  const contact = await adaCap("contacts.contact.create", { contact: { name: { given: "Dana", family: "Patel" } } });
  assert.equal(contact.status, 200);
  const researchHeaders = { ...ada, "idempotency-key": "flow:research:report" };
  const researchInput = {
    query: "Acme Q4 renewal and billing engine readiness",
    sourceFiles: [privateDocId],
    connectorIds: [crmId, uploadId],
    exportToDoc: true,
  };
  const researchRes = await callHttp("copilot.research.create", researchInput, researchHeaders);
  assert.equal(researchRes.status, 200, JSON.stringify(researchRes.body));
  const report = researchRes.body.report as { id: string; title: string; sections: unknown[]; citations: unknown[]; exportedFileId?: string };
  assert.ok(report.sections.length >= 1);
  assert.ok(report.citations.length >= 2);
  assert.ok(report.exportedFileId, "exportToDoc must create a Drive document");
  const replay = await callHttp("copilot.research.create", researchInput, researchHeaders);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.report.id, report.id);
  assert.equal(replay.body.report.exportedFileId, report.exportedFileId);
  const stored = await database.copilot.researchReport("default", report.id);
  assert.ok(stored);
  const citation = stored.citations.find(item => item.source === "contacts");
  assert.ok(citation);
  assert.equal(citation.title, "Dana Patel");
  assert.equal(citation.excerpt, "Dana Patel");

  // A report saved before contact names were flattened must still open and appear in the list.
  const legacyName = { full: "Dana Patel", given: "Dana", family: "Patel" };
  await database.copilot.putResearchReport({
    ...stored,
    citations: stored.citations.map(item => item === citation
      ? { ...item, title: legacyName, excerpt: legacyName } as unknown as typeof item
      : item),
  });

  const exportedRead = await adaCap("drive.file.read", { id: report.exportedFileId! });
  assert.equal(exportedRead.status, 200);
  const reportGet = await callMcp("copilot_research_get", { id: report.id }, adaMcp);
  assert.equal(reportGet.isError, false, reportGet.text);
  assert.equal(reportGet.body.report.id, report.id);
  assert.deepEqual(reportGet.body.report.citations.find((item: { source: string }) => item.source === "contacts"), citation);
  const reportList = await adaCap("copilot.research.list", {});
  assert.equal(reportList.status, 200);
  assert.ok((reportList.body.reports as { id: string }[]).some((r) => r.id === report.id));

  // --- COP-BP-AT-05: Daily spoken summaries + graceful text degradation ---
  const spokenBriefing = await adaCap("copilot.briefing.daily", { day: "2026-12-05", refresh: true });
  assert.equal(spokenBriefing.status, 200, JSON.stringify(spokenBriefing.body));
  assert.equal(spokenBriefing.body.briefing.spoken, true);
  assert.equal(spokenBriefing.body.briefing.audioMediaType, "audio/wav");
  assert.equal(Buffer.from(spokenBriefing.body.briefing.audio as string, "base64").subarray(0, 4).toString("latin1"), "RIFF");

  // Disable speech feature -> graceful degradation to text with explicit reason!
  const featureList = (await adaCap("models.feature.list", {})).body.features as { id: string; version: number }[];
  const speechFeat = featureList.find((f) => f.id === "copilot.answersAloud")!;
  assert.equal((await adaCap("models.feature.disable", { feature: speechFeat.id, expectedVersion: speechFeat.version })).status, 200);

  const textOnlyBriefing = await callMcp("copilot_briefing_daily", { day: "2026-12-05", refresh: true }, adaMcp);
  assert.equal(textOnlyBriefing.isError, false, textOnlyBriefing.text);
  assert.equal(textOnlyBriefing.body.briefing.spoken, false);
  assert.ok(textOnlyBriefing.body.briefing.speechUnavailableReason.length > 0);
  assert.ok(textOnlyBriefing.body.briefing.script.length > 0);

  // --- COP-BP-AT-06: Create decks with the assistant ---
  await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4.1",
      responses: [
        {
          text: JSON.stringify({
            title: "Acme Q4 Renewal",
            slides: [
              { title: "Executive Overview", points: ["Renewal value $120,000", "Negotiation stage"] },
              { title: "Next Steps", points: ["Finalize contract by December 15"] },
            ],
          }),
        },
        {
          text: JSON.stringify({
            slides: [
              { body: ["Renewal value $120,000", "Negotiation stage"], notes: "Highlight the Acme Q4 renewal scope." },
              { body: ["Finalize contract by December 15"], notes: "Confirm legal sign-off and rollout date." },
            ],
          }),
        },
      ],
    }),
  });
  const previewDeck = await adaCap("copilot.deck.create", {
    instructions: "Executive summary of Acme Q4 renewal",
    connectorIds: [crmId],
    apply: false,
  });
  assert.equal(previewDeck.status, 200, JSON.stringify(previewDeck.body));
  assert.equal(previewDeck.body.applied, false);
  assert.ok(previewDeck.body.outline.slides.length >= 1);

  const reviewedOutline = {
    title: "Acme Q4 Renewal Deck",
    slides: [
      { title: "Executive Overview", points: ["Renewal value $120,000", "Negotiation stage"] },
      { title: "Next Steps", points: ["Finalize contract by December 15"] },
    ],
  };
  const createdDeck = await callMcp("copilot_deck_create", {
    instructions: "Executive summary of Acme Q4 renewal",
    name: "Acme Q4 Renewal Deck",
    outline: reviewedOutline,
    apply: true,
  }, adaMcp);
  assert.equal(createdDeck.isError, false, createdDeck.text);
  assert.equal(createdDeck.body.applied, true);
  assert.equal(createdDeck.body.file.kind, "slide");
  assert.equal(createdDeck.body.slides.length, 2);

  // --- COP-BP-AT-07: Standard image generation & editing ---
  const genImg = await adaCap("copilot.image.generate", { prompt: "Minimal geometric workspace icon", shape: "square" });
  assert.equal(genImg.status, 200, JSON.stringify(genImg.body));
  assert.equal(genImg.body.mode, "generate");
  assert.equal(genImg.body.mediaType, "image/png");
  assert.equal(genImg.body.width, 16);
  assert.equal(genImg.body.height, 16);

  const editImg = await callMcp("copilot_image_edit", {
    instructions: "Add warm sunrise lighting",
    sourcePrompt: "Minimal geometric workspace icon",
    sourceData: genImg.body.data,
    shape: "landscape",
  }, adaMcp);
  assert.equal(editImg.isError, false, editImg.text);
  assert.equal(editImg.body.mode, "edit");
  assert.equal(editImg.body.mediaType, "image/png");
  assert.equal(editImg.body.width, 24);
  assert.equal(editImg.body.height, 16);

  // --- COP-BP-AT-08: Connected workspace apps & Private Organizational AI isolation ---
  const appsStatus = await callMcp("copilot_apps_status", {}, adaMcp);
  assert.equal(appsStatus.isError, false, appsStatus.text);
  assert.equal(appsStatus.body.connectors.crm, 1);
  assert.equal(appsStatus.body.connectors.code, 2);
  assert.equal(appsStatus.body.privateAi.orgIsolationEnforced, true);
  assert.ok((appsStatus.body.apps as { id: string; connected: boolean }[]).some((a) => a.id === "drive" && a.connected));

  // Cross-org isolation: Cara in Org B sees ZERO of Org A's connectors, Gems, reports or briefings.
  assert.deepEqual((await callHttp("automation.connector.list", {}, cara)).body.connectors, []);
  assert.deepEqual((await callHttp("copilot.gem.list", {}, cara)).body.gems, []);
  assert.deepEqual((await callHttp("copilot.research.list", {}, cara)).body.reports, []);
  assert.deepEqual((await callHttp("copilot.briefing.list", {}, cara)).body.briefings, []);
  assert.equal((await callHttp("automation.connector.check", { connector: crmId }, cara)).status, 404);
  assert.equal((await callHttp("copilot.gem.get", { id: orgGemId }, cara)).status, 404);

  // Security & authorization regressions (PR #1173 review):
  // 1. GitHub repository dot/traversal segments are refused.
  assert.equal((await adaCap("automation.admin.connector.create", {
    kind: "http", category: "code", name: "Traversal Repo", address: fakeGithub.url,
    code: { sourceType: "github", baseUrl: fakeGithub.url, repository: "../user" },
  })).status, 400, "GitHub traversal repository must be refused");
  assert.equal((await adaCap("automation.admin.connector.create", {
    kind: "http", category: "code", name: "Dot Repo", address: fakeGithub.url,
    code: { sourceType: "github", baseUrl: fakeGithub.url, repository: "owner/.." },
  })).status, 400, "GitHub dot-dot repo segment must be refused");

  // 2. Reserved/invalid authHeader and control characters in secret are refused.
  assert.equal((await adaCap("automation.admin.connector.create", {
    kind: "http", category: "crm", name: "Bad Header", address: fakeCrm.url,
    crm: { protocol: "rest", baseUrl: fakeCrm.url, authHeader: "Host" }, apiKey: "tok",
  })).status, 400, "Reserved HTTP header Host must be refused");
  assert.equal((await adaCap("automation.admin.connector.create", {
    kind: "http", category: "crm", name: "Bad Header Chars", address: fakeCrm.url,
    crm: { protocol: "rest", baseUrl: fakeCrm.url, authHeader: "X-Bad: val" }, apiKey: "tok",
  })).status, 400, "Invalid characters in authHeader must be refused");
  assert.equal((await adaCap("automation.admin.connector.create", {
    kind: "http", category: "crm", name: "CRLF Secret", address: fakeCrm.url,
    crm: { protocol: "rest", baseUrl: fakeCrm.url }, apiKey: "tok\r\nX-Injected: 1",
  })).status, 400, "CRLF characters in secret must be refused");

  // 3. Binary NUL bytes in uploaded code files are refused.
  assert.equal((await adaCap("automation.connector.code.upload", {
    connectorId: uploadId,
    files: [{ path: "src/bin.ts", content: "const x = '\u0000';" }],
  })).status, 400, "NUL bytes in code upload must be refused");

  // 4. Read-only OAuth app token is refused on write capability `copilot.briefing.daily`.
  const readOnlyMcp = (await app("reader-cli", ada, "read")).headers;
  const readOnlyBriefing = await callHttp("copilot.briefing.daily", { day: "2026-12-05", refresh: true }, readOnlyMcp);
  assert.equal(readOnlyBriefing.status, 403, "Read-only token must be refused on copilot.briefing.daily");

  // 5. Regular member Bob cannot create/mutate/delete org connectors/Gems or Ada's personal connectors/Gems.
  assert.equal((await callHttp("automation.admin.connector.create", {
    kind: "code", category: "code", name: "Bob Org Conn", code: { sourceType: "upload" },
  }, bob)).status, 403, "Regular member cannot create org connector");
  assert.equal((await callHttp("automation.connector.delete", { id: crmId }, bob)).status, 404, "Regular member cannot delete org connector");
  assert.equal((await callHttp("automation.connector.delete", { id: uploadId }, bob)).status, 404, "Regular member cannot delete Ada's personal connector");
  assert.equal((await callHttp("copilot.gem.create", {
    name: "Bob Org Gem", instructions: "Not allowed", scope: "organization",
  }, bob)).status, 403, "Regular member cannot create org Gem");
  assert.equal((await callHttp("copilot.gem.update", { id: orgGemId, name: "Hijacked" }, bob)).status, 404, "Regular member cannot update org Gem");
  assert.equal((await callHttp("copilot.gem.delete", { id: orgGemId }, bob)).status, 404, "Regular member cannot delete org Gem");
  assert.equal((await callHttp("copilot.gem.update", { id: personalGemId, name: "Hijacked" }, bob)).status, 404, "Regular member cannot update Ada's personal Gem");
  assert.equal((await callHttp("copilot.gem.delete", { id: personalGemId }, bob)).status, 404, "Regular member cannot delete Ada's personal Gem");

  // --- BP29 + V.2: Ordinary copilot.run.start from Docs, Calendar & Chat calls unified X8 CRM + Code operations ---
  const scriptModel = async (responses: object[]) => {
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses }),
    });
  };
  const waitRunDone = async (runId: string, who: Headers) => {
    for (let i = 0; i < 120; i++) {
      const got = await callHttp("copilot.run.read", { id: runId }, who);
      const runObj = got.body?.run as Record<string, unknown> | undefined;
      if (got.status === 200 && runObj && ["done", "failed", "cancelled"].includes(runObj.state as string)) return runObj;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.fail(`Copilot run ${runId} did not finish in time.`);
  };
  const makeCtx = (moduleId: string, surfaceId: string) => ({
    schemaVersion: 1,
    contextId: `ctx-${moduleId}-${Date.now()}`,
    workspaceId: "default",
    moduleId,
    surfaceId,
    resources: [],
    capturedAt: Date.now(),
    providerId: `${moduleId}.surface`,
  });

  // 1) From Docs (`office`): invokes unified X8 CRM operation (`acme_generic_crm__lookup`)
  await scriptModel([
    { toolCalls: [{ name: "acme_generic_crm__lookup", arguments: { email: "dana@acme.example" } }] },
    { text: "Docs run verified Acme Corp renewal ($120,000) via CRM connector." },
  ]);
  const docsRunStart = await adaCap("copilot.run.start", {
    prompt: "Check our CRM account details for dana@acme.example before updating this proposal doc.",
    context: makeCtx("office", "doc:proposal-1"),
  });
  assert.equal(docsRunStart.status, 200, JSON.stringify(docsRunStart.body));
  const docsRun = await waitRunDone(docsRunStart.body.id as string, ada);
  assert.equal(docsRun.state, "done", JSON.stringify(docsRun));
  const docsCaps = (docsRun.steps as { capability: string; outcome: string }[]).map((s) => `${s.capability}:${s.outcome}`);
  assert.ok(docsCaps.includes("automation.connection.read:done"), `Docs run must call automation.connection.read: ${docsCaps.join(", ")}`);

  // 2) From Calendar (`calendar`): invokes X8 CRM operation for attendee preparation
  await scriptModel([
    { toolCalls: [{ name: "acme_generic_crm__lookup", arguments: { email: "dana@acme.example" } }] },
    { text: "Calendar prep found Dana Patel (VP Operations) at Acme Corp." },
  ]);
  const calRunStart = await adaCap("copilot.run.start", {
    prompt: "Prep me for my meeting with dana@acme.example using CRM context.",
    context: makeCtx("calendar", "calendar:agenda"),
  });
  assert.equal(calRunStart.status, 200, JSON.stringify(calRunStart.body));
  const calRun = await waitRunDone(calRunStart.body.id as string, ada);
  assert.equal(calRun.state, "done", JSON.stringify(calRun));
  assert.ok(
    (calRun.steps as { capability: string; outcome: string }[]).some((s) => s.capability === "automation.connection.read" && s.outcome === "done"),
    `Calendar run must execute X8 CRM read: ${JSON.stringify(calRun.steps)}`,
  );

  // 3) From Chat (`chat`): invokes X8 Code operation (`local_billing_folder__query`) for code context
  await scriptModel([
    { toolCalls: [{ name: "local_billing_folder__query", arguments: { query: "annualCost" } }] },
    { text: "Chat run checked src/pricing.ts: annualCost multiplies seats * 18 * 12." },
  ]);
  const chatRunStart = await adaCap("copilot.run.start", {
    prompt: "Search our codebase for how annualCost is computed.",
    context: makeCtx("chat", "chat:room-1"),
  });
  assert.equal(chatRunStart.status, 200, JSON.stringify(chatRunStart.body));
  const chatRun = await waitRunDone(chatRunStart.body.id as string, ada);
  assert.equal(chatRun.state, "done", JSON.stringify(chatRun));
  assert.ok(
    (chatRun.steps as { capability: string; outcome: string }[]).some((s) => s.capability === "automation.connection.read" && s.outcome === "done"),
    `Chat run must execute X8 Code read: ${JSON.stringify(chatRun.steps)}`,
  );

  // Also verify MAX_TOOLS=128 priority headroom: office_sheet_write is STILL offered alongside unified X8 outside tools!
  const stubReqs = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; tools?: string[] }[];
  const officeChatReq = stubReqs.find((r) => r.path === "/v1/chat/completions" && r.tools?.includes("acme_generic_crm__lookup") && r.tools?.includes("office_sheet_write"));
  assert.ok(officeChatReq, "Office Copilot run must keep office_sheet_write alongside unified X8 connector tools under MAX_TOOLS=128");

  // --- COP-BP-AT-09: Update & delete + declared events ---
  assert.equal((await adaCap("copilot.gem.update", { id: personalGemId, description: "Updated specialist" })).status, 200);
  assert.equal((await adaCap("copilot.gem.delete", { id: personalGemId })).body.deleted, true);
  assert.equal((await adaCap("automation.connector.delete", { id: uploadId })).body.removed, uploadId);

  const eventList = (await adaCap("workspace.event.list", { limit: 100 })).body as { events?: { type: string }[] } | { type: string }[];
  const types = new Set((Array.isArray(eventList) ? eventList : eventList.events ?? []).map((e) => e.type));
  for (const expected of [
    "automation.connector.changed",
    "copilot.gem.created",
    "copilot.gem.updated",
    "copilot.gem.deleted",
    "copilot.research.created",
    "copilot.briefing.created",
    "copilot.image.generated",
  ]) {
    assert.ok(types.has(expected), `Expected declared event ${expected} in ${[...types].join(", ")}`);
  }
});
