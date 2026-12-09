import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { routes, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { EventEnvelope } from "@open-workspace/core/event";
import {
  PRODUCT_FEEDBACK_CAPABILITIES,
  PRODUCT_FEEDBACK_MAX_SCREENSHOT_BYTES,
  productFeedbackSubmittedEvent,
  type ProductFeedbackIssue,
} from "@open-workspace/core/product-feedback";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP82 RD.3 — Product Feedback Capabilities (`admin.feedback.{submit,list,get}`)
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   1. Model-free P.3 baseline: all 3 capabilities ready in HTTP & MCP with zero AI model configured.
 *   2. Privacy & sanitization: default submission stores `reporterUserId: null`, `reporterIncluded: false`,
 *      strips tokens/emails/query params from `pagePath` & `clientInfo`, and emits `admin.feedback.submitted`
 *      with zero PII.
 *   3. Screenshot validation: accepts valid PNG/JPEG/WebP data URLs; rejects SVG, HTML, `javascript:`,
 *      bad magic bytes, and `> 2 MB` payloads with `400 invalid_input`.
 *   4. RBAC & workspace isolation: guests refused (`403`); non-admin members see ONLY their own opted-in
 *      issues (never anonymous or another member's); unrestricted org admins AND `admin.reports.read`
 *      holders see all workspace feedback issues; cross-workspace isolation strictly enforced.
 *   5. Optional `WORKSPACE_FEEDBACK_ISSUE_URL` webhook mirroring works cleanly without blocking persistence.
 */

const ORIGIN = "https://workspace.example";

// Minimal valid magic-byte payloads for PNG, JPEG, and WebP.
const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64")}`;

const VALID_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]).toString("base64")}`;

const VALID_WEBP_DATA_URL = `data:image/webp;base64,${Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]).toString("base64")}`;

let pg: TestPostgres | undefined;
after(async () => {
  await pg?.stop();
});

async function setupHarness(
  t: TestContext,
  engine: "sqlite" | "postgres",
  extraEnv: Record<string, string> = {},
) {
  let dbEnv: Record<string, string> = {};
  if (engine === "postgres") {
    pg ??= await startTestPostgres();
    dbEnv = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() };
  }
  const capturedEvents: EventEnvelope[] = [];
  const observer: ServerModule = {
    manifest: {
      id: "bp82feedbackprobe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [EVENTS],
    },
    start(_ctx, services) {
      const stop = services.get(EVENTS).listen((ev) => {
        capturedEvents.push(ev);
      });
      return { close() { stop(); } };
    },
  };

  const ws = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_URL: ORIGIN,
      WORKSPACE_WORKER: "off",
      ...dbEnv,
      ...extraEnv,
    },
    [...installed, observer],
  );

  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await ws.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const callMcp = async <T = unknown,>(name: string, args: object, headers: Headers) => {
    const res = await ws.mcp("tools/call", { name: toolName(name), arguments: args }, headers);
    assert.equal(res.status, 200, `MCP ${name} transport status ${res.status}`);
    const body = res.body as {
      result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: unknown };
      error?: { message?: string };
    };
    const text = body.result?.content?.[0]?.text;
    let parsed: T | undefined = body.result?.structuredContent as T | undefined;
    if (parsed === undefined && typeof text === "string") {
      try {
        parsed = JSON.parse(text) as T;
      } catch { /* ignore non-JSON text */ }
    }
    return { ...body, parsed };
  };

  return { ws, capturedEvents, okHttp, callMcp };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP82 RD.3 Product Feedback on ${engine.toUpperCase()} (HTTP + MCP + privacy + magic bytes + RBAC + model-free)`, async (t) => {
    // In-process stand-in webhook mirror on 127.0.0.1
    const mirroredPayloads: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const webhookServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        mirroredPayloads.push({ auth: req.headers.authorization, body: parsed });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ html_url: `https://tracker.example.test/issues/${mirroredPayloads.length}` }));
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", () => resolve()));
    const webhookPort = (webhookServer.address() as AddressInfo).port;
    t.after(() => new Promise<void>((resolve) => webhookServer.close(() => resolve())));

    const { ws, capturedEvents, okHttp, callMcp } = await setupHarness(t, engine, {
      WORKSPACE_FEEDBACK_ISSUE_URL: `http://127.0.0.1:${webhookPort}/issues`,
      WORKSPACE_FEEDBACK_ISSUE_TOKEN: "fixture-feedback-webhook-token",
    });

    const ada = await ws.person("ada", "owner", "default");
    const grace = await ws.person("grace", "member", "default");
    const bob = await ws.person("bob", "member", "default");
    const reportReader = await ws.person("linus", "member", "default");
    const guest = await ws.person("guest-eve", "guest", "default");

    const sessionOf = async (headers: Headers) =>
      (await ws.call("GET", routes.session, undefined, headers)).body as Session;
    const adaSession = await sessionOf(ada);
    const graceSession = await sessionOf(grace);
    const reportReaderSession = await sessionOf(reportReader);
    const graceId = graceSession.principal!.user.id;
    const reportReaderId = reportReaderSession.principal!.user.id;

    // 1. Model-free P.3 baseline: zero models configured, all 3 capabilities ready in HTTP & MCP
    assert.equal(adaSession.modelsConfigured, false, "must start model-free (P.3)");
    const catalog = (await ws.call("GET", routes.capabilities, undefined, grace)).body as CatalogEntry[];
    for (const capId of Object.values(PRODUCT_FEEDBACK_CAPABILITIES)) {
      const entry = catalog.find((c) => c.id === capId);
      assert.ok(entry, `Expected ${capId} in capability catalog`);
      assert.equal(entry.availability.state, "ready", `${capId} must be ready without any model`);
      assert.deepEqual(
        [...entry.channels].sort(),
        ["automation", "cli", "http", "mcp"],
        `${capId} must expose all 4 channels`,
      );
    }

    // 2. Anonymous submission (default includeReporter omitted) + strict PII scrubbing + PNG screenshot
    const anonIssue = await okHttp<ProductFeedbackIssue>(
      PRODUCT_FEEDBACK_CAPABILITIES.submit,
      {
        category: "usability",
        summary: "Tighten spacing on decision list filter",
        description: "The filter pills wrap onto two lines on 1280px displays.",
        pagePath: "https://workspace.example/#/decisions?token=secret123&email=grace@example.com#extra",
        screenshotDataUrl: VALID_PNG_DATA_URL,
        screenshotEdited: true,
        clientInfo: {
          viewport: "1280x800 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
          locale: "en-US grace@example.com",
          theme: "light",
        },
      },
      grace,
    );

    assert.equal(anonIssue.category, "usability");
    assert.deepEqual(anonIssue.labels, ["feedback", "usability"]);
    assert.equal(anonIssue.pagePath, "#/decisions", "query params, tokens, and email must be stripped from pagePath");
    assert.equal(anonIssue.hasScreenshot, true);
    assert.equal(anonIssue.screenshotMime, "image/png");
    assert.equal(anonIssue.screenshotEdited, true);
    assert.equal(anonIssue.reporterIncluded, false);
    assert.equal(anonIssue.reporterUserId, null, "reporterUserId MUST be null when includeReporter is not true");
    assert.equal(anonIssue.reporterName, null, "reporterName MUST be null when includeReporter is not true");
    assert.ok(!anonIssue.clientInfo?.viewport?.includes("eyJhbGci"), "JWT must be scrubbed from clientInfo");
    assert.ok(!anonIssue.clientInfo?.locale?.includes("grace@example.com"), "email must be scrubbed from clientInfo");
    assert.equal(anonIssue.externalIssueUrl, "https://tracker.example.test/issues/1");
    assert.equal(mirroredPayloads.length, 1);
    assert.equal(mirroredPayloads[0]!.auth, "Bearer fixture-feedback-webhook-token");
    assert.equal(mirroredPayloads[0]!.body.pagePath, "#/decisions");
    assert.equal("reporterUserId" in mirroredPayloads[0]!.body, false, "webhook mirror must not send reporterUserId");

    // Verify declared event carries ZERO PII (poll briefly for async PostgreSQL outbox confirmation)
    let ev: EventEnvelope | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      ev = capturedEvents.find(
        (e) => e.type === productFeedbackSubmittedEvent.type && (e.data as { id?: string }).id === anonIssue.id,
      );
      if (ev) break;
      await delay(25);
    }
    assert.ok(ev, "admin.feedback.submitted event must be published");
    const evData = ev.data as Record<string, unknown>;
    assert.deepEqual(Object.keys(evData).sort(), [
      "category",
      "hasScreenshot",
      "id",
      "labels",
      "pagePath",
      "reporterIncluded",
      "screenshotEdited",
    ]);
    assert.equal(evData.reporterIncluded, false);
    assert.equal(evData.pagePath, "#/decisions");

    // 3. Opt-in reporter submission via MCP + JPEG and WebP acceptance
    const graceMcp = (await ws.app("Grace Feedback MCP", grace, "read write")).headers;
    const mcpSubmit = await callMcp<ProductFeedbackIssue>(
      PRODUCT_FEEDBACK_CAPABILITIES.submit,
      {
        category: "bug",
        summary: "Keyboard focus jumps after closing drawer",
        description: "Pressing Escape returns focus to body instead of trigger button.",
        pagePath: "#/drive?foo=bar",
        screenshotDataUrl: VALID_JPEG_DATA_URL,
        screenshotEdited: false,
        includeReporter: true,
      },
      graceMcp,
    );
    assert.equal(mcpSubmit.result?.isError, undefined, `MCP submit error: ${JSON.stringify(mcpSubmit)}`);
    const graceSignedIssue = mcpSubmit.parsed!;
    assert.ok(graceSignedIssue?.id);
    assert.deepEqual(graceSignedIssue.labels, ["feedback", "bug"]);
    assert.equal(graceSignedIssue.pagePath, "#/drive");
    assert.equal(graceSignedIssue.screenshotMime, "image/jpeg");
    assert.equal(graceSignedIssue.reporterIncluded, true);
    assert.equal(graceSignedIssue.reporterUserId, graceId);

    const webpIssue = await okHttp<ProductFeedbackIssue>(
      PRODUCT_FEEDBACK_CAPABILITIES.submit,
      {
        category: "suggestion",
        summary: "Add keyboard shortcut for Help Centre",
        description: "Pressing Shift+? could jump straight to Help Centre.",
        pagePath: "#/help",
        screenshotDataUrl: VALID_WEBP_DATA_URL,
        includeReporter: true,
      },
      bob,
    );
    assert.equal(webpIssue.screenshotMime, "image/webp");

    // 4. Screenshot security validation: reject SVG, HTML, javascript:, bad magic bytes,
    //    non-canonical base64 (trailing junk after '=', multiple '===', non-zero pad bits, bad length), and > 2 MB
    const png8Bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // "iVBORw0KGgo=" (ends with '=')
    const png8B64 = png8Bytes.toString("base64"); // "iVBORw0KGgo="
    const invalidScreenshots = [
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "javascript:alert(1)",
      `data:image/png;base64,${Buffer.from("not-a-png-at-all").toString("base64")}`,
      // Trailing junk after '=' padding
      `data:image/png;base64,${png8B64}AAAA`,
      // Multiple '====' padding with trailing junk
      "data:image/png;base64,iVBORw0KGgo====AAAA",
      // Invalid length (not multiple of 4)
      `data:image/png;base64,${png8B64.slice(0, -1)}`,
      // Non-zero padding bits ('o' -> 'p' flips unused trailing bits in final quantum)
      `data:image/png;base64,${png8B64.slice(0, -2)}p=`,
      // Exceeds 2 MiB
      `data:image/png;base64,${Buffer.concat([
        png8Bytes,
        Buffer.alloc(PRODUCT_FEEDBACK_MAX_SCREENSHOT_BYTES + 64, 0x41),
      ]).toString("base64")}`,
    ];
    for (const bad of invalidScreenshots) {
      const rejected = await ws.capability(
        PRODUCT_FEEDBACK_CAPABILITIES.submit,
        {
          category: "bug",
          summary: "Bad payload test",
          description: "Must be rejected cleanly.",
          pagePath: "#/drive",
          screenshotDataUrl: bad,
        },
        grace,
      );
      assert.equal(rejected.status, 400, `Invalid screenshot must return 400, got ${rejected.status}`);
    }

    // 5. RBAC & visibility:
    //    - Guest refused on submit, list, get
    for (const [capId, payload] of [
      [PRODUCT_FEEDBACK_CAPABILITIES.submit, { category: "other", summary: "Guest", description: "Nope", pagePath: "#/" }],
      [PRODUCT_FEEDBACK_CAPABILITIES.list, {}],
      [PRODUCT_FEEDBACK_CAPABILITIES.get, { id: anonIssue.id }],
    ] as const) {
      const guestRes = await ws.capability(capId, payload, guest);
      assert.equal(guestRes.status, 403, `Guest must be refused on ${capId}`);
    }

    //    - Non-admin member (Grace) lists ONLY her own opted-in issue (never anonymous or Bob's!)
    const graceList = await okHttp<{ issues: ProductFeedbackIssue[] }>(PRODUCT_FEEDBACK_CAPABILITIES.list, {}, grace);
    assert.deepEqual(graceList.issues.map((i) => i.id), [graceSignedIssue.id]);
    assert.equal(graceList.issues[0]!.screenshotDataUrl, undefined, "list omits raw screenshotDataUrl by default");

    //    - Grace can get her own opted-in issue over HTTP and MCP, but is refused (403) on anon & Bob's
    const graceOwnGet = await callMcp<ProductFeedbackIssue>(PRODUCT_FEEDBACK_CAPABILITIES.get, { id: graceSignedIssue.id }, graceMcp);
    assert.equal(graceOwnGet.parsed?.id, graceSignedIssue.id);
    assert.equal((await ws.capability(PRODUCT_FEEDBACK_CAPABILITIES.get, { id: anonIssue.id }, grace)).status, 403);
    assert.equal((await ws.capability(PRODUCT_FEEDBACK_CAPABILITIES.get, { id: webpIssue.id }, grace)).status, 403);

    //    - Delegated MCP token for org admin `ada` with ONLY `"read write"` (NO `administer`) MUST NOT see
    //      anonymous or other members' feedback issues (`admin.feedback.list` omits them; `get` returns 403).
    const adaNonAdminMcp = (await ws.app("Ada Non-Admin MCP", ada, "read write")).headers;
    const adaDelegatedList = await callMcp<{ issues: ProductFeedbackIssue[] }>(
      PRODUCT_FEEDBACK_CAPABILITIES.list,
      {},
      adaNonAdminMcp,
    );
    assert.equal(adaDelegatedList.result?.isError, undefined);
    const delegatedIds = (adaDelegatedList.parsed?.issues ?? []).map((i) => i.id);
    assert.equal(delegatedIds.includes(anonIssue.id), false, "delegated non-administer token must not list anonIssue");
    assert.equal(delegatedIds.includes(graceSignedIssue.id), false, "delegated non-administer token must not list graceSignedIssue");
    assert.equal(delegatedIds.includes(webpIssue.id), false, "delegated non-administer token must not list webpIssue");
    const adaDelegatedGetAnon = await ws.capability(
      PRODUCT_FEEDBACK_CAPABILITIES.get,
      { id: anonIssue.id },
      adaNonAdminMcp,
    );
    assert.equal(adaDelegatedGetAnon.status, 403, "delegated non-administer token must get 403 on anonIssue");

    //    - Unrestricted org admin (Ada) sees ALL 3 workspace feedback issues and can inspect screenshots
    const adaList = await okHttp<{ issues: ProductFeedbackIssue[] }>(PRODUCT_FEEDBACK_CAPABILITIES.list, {}, ada);
    assert.equal(adaList.issues.length, 3);
    const adaAnonDetail = await okHttp<ProductFeedbackIssue>(
      PRODUCT_FEEDBACK_CAPABILITIES.get,
      { id: anonIssue.id },
      ada,
    );
    assert.equal(adaAnonDetail.screenshotDataUrl, VALID_PNG_DATA_URL);
    assert.equal(adaAnonDetail.reporterUserId, null);

    //    - Delegated member holding `admin.reports.read` org-wide ALSO sees all 3 workspace issues
    const customRole = await okHttp<{ id: string }>(
      "admin.role.create",
      {
        name: "Feedback Reviewer",
        description: "Can read organization reports and product feedback",
        privileges: ["admin.reports.read"],
      },
      ada,
    );
    await okHttp(
      "admin.role.assignment.assign",
      {
        roleId: customRole.id,
        principalKind: "user",
        principalId: reportReaderId,
        scopeKind: "organization",
      },
      ada,
    );
    const readerList = await okHttp<{ issues: ProductFeedbackIssue[] }>(
      PRODUCT_FEEDBACK_CAPABILITIES.list,
      {},
      reportReader,
    );
    assert.equal(readerList.issues.length, 3, "admin.reports.read holder must see all workspace feedback issues");

    // 6. Cross-workspace isolation: Org B owner cannot see Org A feedback
    await ws.database.accounts.addAdministrator("ada@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("ada@example.com", adaSession.principal!.user.id);
    const orgB = await okHttp<{ id: string }>(
      "organization.organization.create",
      { name: "Other Org B" },
      ada,
    );
    const orgBOwner = await ws.person("orgb-owner", "owner", orgB.id);
    const orgBList = await okHttp<{ issues: ProductFeedbackIssue[] }>(
      PRODUCT_FEEDBACK_CAPABILITIES.list,
      {},
      orgBOwner,
    );
    assert.equal(orgBList.issues.length, 0, "Org B must not see Org A feedback issues");
    const orgBGet = await ws.capability(PRODUCT_FEEDBACK_CAPABILITIES.get, { id: anonIssue.id }, orgBOwner);
    assert.equal(orgBGet.status, 404, "Org B must get 404 for Org A feedback issue ID");
  });
}
