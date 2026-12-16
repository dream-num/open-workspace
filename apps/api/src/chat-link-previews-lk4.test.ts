import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  CHAT_LINK_PREVIEW_IMAGE_KEY,
  chatLinkPreviewImageUrl,
  LINK_PREVIEW_FETCHER,
  type LinkPreviewTransport,
  type OutsideLinkPreview,
} from "@open-workspace/chat-server/link-preview";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * LK4: Previews of outside links in Chat (CHAT-131, CHAT-132, CHAT-133; scenarios 24–26),
 * over HTTP and MCP, on both SQLite and PostgreSQL:
 * - Scenario 24: Valid public https article fetches preview via guarded client, parses <head> in worker,
 *   stores sanitized raster image in `chat-link-previews` served via authenticated route with
 *   `Cache-Control: private, max-age=3600` (unauthenticated & cross-org denied), stores preview on sent
 *   message, and indexes preview title for `chat.message.search`.
 * - Scenario 25: Refusals (`http://`, private/loopback/metadata IP, SSRF redirect, blocked domain,
 *   allowlist mismatch, SVG image skipped, 401 login-required, timeout) return `{ preview: null }` cleanly;
 *   removing preview before send (`linkPreview: null`) stores no preview; editing with same link keeps
 *   preview without refetch; editing with new link updates preview and cleans up old image; recalling or
 *   retaining a message removes stored preview & deletes unreferenced image blob (while preserving shared
 *   images until the last referencing message is removed) and removes it from search.
 * - Scenario 26: Organization & personal policies (`chat.linkCards.workspace`, `chat.linkPreviews.outside`,
 *   `chat.linkPreviews.withGuests`, `blockedDomains`, `allowedDomains`, `cacheMinutes`, personal toggle
 *   via `chat.preference.update`) govern previewing and sending, publish `chat.policy.changed`, and work
 *   identically over HTTP and MCP.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "latin1");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function validPng(tag: string): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(24, 0);
  ihdr.writeUInt32BE(24, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  // Embed unique pixel payload in IDAT so distinct images have distinct SHA-256 keys.
  const idat = Buffer.concat([Buffer.from([0x78, 0x9c, 0x63, 0x00]), Buffer.from(tag, "latin1"), Buffer.from([0x00, 0x01])]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("tEXt", Buffer.from("Author\0should-be-stripped", "latin1")),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function lk4Fixture(options: { transport: LinkPreviewTransport; now: () => number }): ServerModule {
  return {
    manifest: {
      id: "lk4fixture",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      provides: [LINK_PREVIEW_FETCHER, TIME],
      requires: [],
    },
    async start(_context, services) {
      services.provide(LINK_PREVIEW_FETCHER, options.transport);
      services.provide(TIME, { now: () => new Date(options.now()).toISOString() } as never);
      return { status: () => ({ ready: true }) };
    },
  };
}

async function runSuite(
  t: TestContext,
  engine: "sqlite" | "postgres",
  databaseUrl?: string,
) {
  let clock = Date.now();
  const fetchCounts = new Map<string, number>();
  const heroOne = validPng("hero-one");
  const heroTwo = validPng("hero-two");

  const transport: LinkPreviewTransport = async ({ url }) => {
    fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
    if (url === "https://docs.public-example.org/release-notes") {
      return {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: Buffer.from(`<!doctype html><html><head>
          <meta property="og:title" content="Aurora Borealis Release">
          <meta property="og:description" content="Everything new in the winter platform release.">
          <meta property="og:site_name" content="Public Example Docs">
          <meta property="og:image" content="https://cdn.public-example.org/hero-1.png">
        </head><body><nav>Menu</nav><main>Snow &amp; ice<script>untrusted()</script>
          <p hidden>Invisible</p><p>New features</p></main><footer>Legal</footer></body></html>`),
      };
    }
    if (url === "https://docs.public-example.org/second-guide") {
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(`<html><head>
          <meta name="twitter:title" content="Second Engineering Guide">
          <meta name="twitter:description" content="Architecture walkthrough.">
          <meta name="twitter:image" content="https://cdn.public-example.org/hero-2.png">
        </head></html>`),
      };
    }
    if (url === "https://cdn.public-example.org/hero-1.png") {
      return { status: 200, headers: { "content-type": "image/png" }, body: heroOne };
    }
    if (url === "https://cdn.public-example.org/hero-2.png") {
      return { status: 200, headers: { "content-type": "image/png" }, body: heroTwo };
    }
    if (url === "https://docs.public-example.org/svg-only") {
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(`<html><head><title>Vector Page</title><meta property="og:image" content="https://cdn.public-example.org/icon.svg"></head></html>`),
      };
    }
    if (url === "https://cdn.public-example.org/icon.svg") {
      return { status: 200, headers: { "content-type": "image/svg+xml" }, body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') };
    }
    if (url === "https://docs.public-example.org/redir-loopback") {
      return { status: 302, headers: { location: "https://127.0.0.1/secret" }, body: Buffer.alloc(0) };
    }
    if (url === "https://docs.public-example.org/private-401") {
      return { status: 401, headers: { "content-type": "text/html" }, body: Buffer.from("<html><head><title>Login</title></head></html>") };
    }
    if (url === "https://docs.public-example.org/slow-timeout") {
      throw new Error("Request timed out.");
    }
    return { status: 404, headers: { "content-type": "text/html" }, body: Buffer.alloc(0) };
  };

  const env: Record<string, string> = {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,lk4fixture",
    WORKSPACE_TESTING: "1",
    WORKSPACE_WORKER: "off",
    ...(engine === "postgres" && databaseUrl
      ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl }
      : {}),
  };

  const srv = await accountsServer(
    t,
    env,
    [...installed, lk4Fixture({ transport, now: () => clock })],
    { clock: () => clock },
  );

  const admin = await srv.person("admin", "owner", "default");
  const ada = await srv.person("ada", "member", "default");
  const bob = await srv.person("bob", "member", "default");
  const guest = await srv.person("guest", "guest", "default");
  await srv.organization("other", "Other Org");
  const outsider = await srv.person("outsider", "owner", "other");

  const mcpCall = async (headers: Headers, capabilityId: string, args: Record<string, unknown>) => {
    const res = await srv.mcp("tools/call", { name: toolName(capabilityId), arguments: args }, headers);
    assert.equal(res.status, 200, `MCP HTTP status for ${capabilityId}`);
    const payload = res.body.result?.structuredContent ?? JSON.parse(res.body.result?.content?.[0]?.text ?? "{}");
    return { isError: Boolean(res.body.result?.isError), payload };
  };

  // Create an internal space with ada & bob, and a guest space with ada & guest.
  const spaceRes = await srv.capability("chat.conversation.create", {
    kind: "space",
    name: "Engineering",
    people: ["bob"],
  }, ada);
  assert.equal(spaceRes.status, 200);
  const spaceId = spaceRes.body.id as string;

  const guestSpaceRes = await srv.capability("chat.conversation.create", {
    kind: "space",
    name: "Partners",
    allowsGuests: true,
    people: ["guest"],
  }, ada);
  assert.equal(guestSpaceRes.status, 200);
  const guestSpaceId = guestSpaceRes.body.id as string;

  // ---------------------------------------------------------------------------------------------------------------
  // Scenario 24: Valid article preview over HTTP & MCP, local sanitized blob image, message send & search by title.

  const previewRes = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, ada);
  assert.equal(previewRes.status, 200);
  const preview = previewRes.body.preview as OutsideLinkPreview;
  assert.ok(preview);
  assert.equal(preview.url, "https://docs.public-example.org/release-notes");
  assert.equal(preview.title, "Aurora Borealis Release");
  assert.equal(preview.description, "Everything new in the winter platform release.");
  assert.equal(preview.siteName, "Public Example Docs");
  assert.ok(preview.imageKey && CHAT_LINK_PREVIEW_IMAGE_KEY.test(preview.imageKey));

  // Verify the sanitized image is served through the authenticated Chat route with private caching.
  const imgUrl = chatLinkPreviewImageUrl(preview.imageKey);
  const authedImg = await srv.server.app.inject({
    method: "GET",
    url: imgUrl,
    headers: { host: new URL(srv.config.url!).host, ...bob },
  });
  assert.equal(authedImg.statusCode, 200);
  assert.equal(authedImg.headers["content-type"], "image/png");
  assert.equal(authedImg.headers["cache-control"], "private, max-age=3600");
  assert.equal(authedImg.headers["x-content-type-options"], "nosniff");
  // Stripped tEXt metadata must not appear in served bytes.
  assert.equal(authedImg.rawPayload.includes(Buffer.from("should-be-stripped")), false);

  // Unauthenticated and cross-organization requests are refused.
  const unauthedImg = await srv.server.app.inject({
    method: "GET",
    url: imgUrl,
    headers: { host: new URL(srv.config.url!).host },
  });
  assert.equal(unauthedImg.statusCode, 401);
  const crossOrgImg = await srv.server.app.inject({
    method: "GET",
    url: imgUrl,
    headers: { host: new URL(srv.config.url!).host, ...outsider },
  });
  assert.equal(crossOrgImg.statusCode, 404);

  // Verify MCP parity for chat.link.preview (and hits per-org cache without refetching!).
  const adaApp = await srv.app("LK4 MCP Client", ada, "read write");
  const hitsBeforeMcp = fetchCounts.get("https://docs.public-example.org/release-notes") ?? 0;
  const mcpPreview = await mcpCall(adaApp.headers, "chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  });
  assert.equal(mcpPreview.isError, false);
  assert.deepEqual(mcpPreview.payload.preview, preview);
  assert.equal(fetchCounts.get("https://docs.public-example.org/release-notes"), hitsBeforeMcp, "per-org cache avoids refetch");

  const url = "https://docs.public-example.org/release-notes";
  const article = await srv.capability("chat.link.read", { url }, ada);
  assert.equal(article.status, 200, JSON.stringify(article.body));
  assert.equal(article.body.text, "Snow & ice New features");
  assert.equal(article.body.title, "Aurora Borealis Release");
  assert.deepEqual((await mcpCall(adaApp.headers, "chat.link.read", { url })).payload, article.body);
  assert.equal((await srv.capability("chat.link.read", { url }, guest)).status, 403);

  // Send message M1 with the accepted preview; reader Bob sees stored preview cleanly.
  const m1Res = await srv.capability("chat.message.send", {
    conversation: spaceId,
    text: "Check out https://docs.public-example.org/release-notes",
    linkPreview: preview,
  }, ada);
  assert.equal(m1Res.status, 200);
  assert.deepEqual(m1Res.body.linkPreview, preview);
  const m1Id = m1Res.body.id as string;

  const bobRead = await srv.capability("chat.message.get", { conversation: spaceId, message: m1Id }, bob);
  assert.equal(bobRead.status, 200);
  assert.deepEqual(bobRead.body.linkPreview, preview);

  // Search finds M1 by its outside preview title ("Aurora Borealis"), even though the message text doesn't say it!
  const searchHit = await srv.capability("chat.message.search", {
    query: "Aurora Borealis",
    conversation: spaceId,
  }, bob);
  assert.equal(searchHit.status, 200);
  assert.equal(searchHit.body.results.length, 1);
  assert.equal(searchHit.body.results[0].id, m1Id);

  // ---------------------------------------------------------------------------------------------------------------
  // Scenario 25: Refusals, removed-before-send, edit link change/keep, recall & retention blob cleanup.

  for (const badUrl of [
    "http://docs.public-example.org/release-notes",
    "https://127.0.0.1/admin",
    "https://10.0.0.5/internal",
    "https://169.254.169.254/latest/meta-data",
    "https://docs.public-example.org/redir-loopback",
    "https://docs.public-example.org/private-401",
    "https://docs.public-example.org/slow-timeout",
  ]) {
    assert.notEqual((await srv.capability("chat.link.read", { url: badUrl }, ada)).status, 200);
    const res = await srv.capability("chat.link.preview", { url: badUrl, conversation: spaceId }, ada);
    assert.equal(res.status, 200, `refusal for ${badUrl} returns 200 with preview: null`);
    assert.deepEqual(res.body, { preview: null }, `expected null preview for ${badUrl}`);
  }

  // SVG image is rejected while HTML title still previews without an imageKey.
  const svgRes = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/svg-only",
    conversation: spaceId,
  }, ada);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.body.preview?.title, "Vector Page");
  assert.equal(svgRes.body.preview?.imageKey, undefined);

  // Removed-before-send (`linkPreview: null`): message stores no preview.
  const mRemovedBeforeSend = await srv.capability("chat.message.send", {
    conversation: spaceId,
    text: "Plain link https://docs.public-example.org/release-notes",
    linkPreview: null,
  }, ada);
  assert.equal(mRemovedBeforeSend.status, 200);
  assert.equal(mRemovedBeforeSend.body.linkPreview, undefined);

  // Editing M1 without changing the link keeps the stored preview WITHOUT refetching!
  const hitsBeforeKeepEdit = fetchCounts.get("https://docs.public-example.org/release-notes") ?? 0;
  const editKeep = await srv.capability("chat.message.edit", {
    conversation: spaceId,
    message: m1Id,
    text: "Updated note: https://docs.public-example.org/release-notes",
  }, ada);
  assert.equal(editKeep.status, 200);
  assert.deepEqual(editKeep.body.linkPreview, preview);
  assert.equal(fetchCounts.get("https://docs.public-example.org/release-notes"), hitsBeforeKeepEdit);

  // Send M2 sharing the same preview imageKey so we can test reference counting on edit/recall.
  const m2Res = await srv.capability("chat.message.send", {
    conversation: spaceId,
    text: "Second share https://docs.public-example.org/release-notes",
    linkPreview: preview,
  }, ada);
  assert.equal(m2Res.status, 200);
  const m2Id = m2Res.body.id as string;

  // Editing M1 to a DIFFERENT URL refetches the new preview; hero-1 stays alive because M2 still references it!
  const editChanged = await srv.capability("chat.message.edit", {
    conversation: spaceId,
    message: m1Id,
    text: "Now see https://docs.public-example.org/second-guide",
  }, ada);
  assert.equal(editChanged.status, 200);
  const secondPreview = editChanged.body.linkPreview as OutsideLinkPreview;
  assert.ok(secondPreview);
  assert.equal(secondPreview.title, "Second Engineering Guide");
  assert.ok(secondPreview.imageKey && secondPreview.imageKey !== preview.imageKey);

  // hero-1 is still served because M2 references it.
  const hero1StillPresent = await srv.server.app.inject({
    method: "GET",
    url: chatLinkPreviewImageUrl(preview.imageKey),
    headers: { host: new URL(srv.config.url!).host, ...bob },
  });
  assert.equal(hero1StillPresent.statusCode, 200);

  // Switch to recall mode and recall M2 -> hero-1 now has 0 references and is deleted!
  const recallPolicy = await srv.capability("chat.policy.update", { messageTakeBack: "recall" }, admin);
  assert.equal(recallPolicy.status, 200);

  const recallM2 = await srv.capability("chat.message.remove", { conversation: spaceId, message: m2Id }, ada);
  assert.equal(recallM2.status, 200);
  assert.equal(recallM2.body.mode, "recall");

  const hero1AfterRecall = await srv.server.app.inject({
    method: "GET",
    url: chatLinkPreviewImageUrl(preview.imageKey),
    headers: { host: new URL(srv.config.url!).host, ...bob },
  });
  assert.equal(hero1AfterRecall.statusCode, 404, "recalling the last referencing message deletes the stored preview image");

  // Recalled M2 no longer appears in search for "Aurora Borealis".
  const searchAfterRecall = await srv.capability("chat.message.search", {
    query: "Aurora Borealis",
    conversation: spaceId,
  }, bob);
  assert.equal(searchAfterRecall.status, 200);
  assert.equal(searchAfterRecall.body.results.length, 0);

  // Retention sweep deletes M1 (with secondPreview) and removes hero-2 from blob storage!
  const hero2BeforeRetention = await srv.server.app.inject({
    method: "GET",
    url: chatLinkPreviewImageUrl(secondPreview.imageKey!),
    headers: { host: new URL(srv.config.url!).host, ...bob },
  });
  assert.equal(hero2BeforeRetention.statusCode, 200);

  const expPolicy = await srv.capability("chat.policy.update", { messageExpiryDays: 1 }, admin);
  assert.equal(expPolicy.status, 200);
  clock += 2 * 24 * 60 * 60 * 1000;
  const sweep = await srv.capability("chat.retention.sweep", { dryRun: false }, admin);
  assert.equal(sweep.status, 200);
  assert.ok(sweep.body.removed >= 1);

  const hero2AfterRetention = await srv.server.app.inject({
    method: "GET",
    url: chatLinkPreviewImageUrl(secondPreview.imageKey!),
    headers: { host: new URL(srv.config.url!).host, ...bob },
  });
  assert.equal(hero2AfterRetention.statusCode, 404, "retention sweep removes stored preview image");

  // Reset expiry so later messages aren't expired.
  await srv.capability("chat.policy.update", { messageExpiryDays: 0 }, admin);

  // ---------------------------------------------------------------------------------------------------------------
  // Scenario 26: Organization & personal policies govern previews (withGuests, blockedDomains, outside, personal).

  // 26a. Disable previews in guest conversations.
  const guestPolicyOff = await srv.capability("chat.policy.update", {
    outsideLinkPreviewsWithGuests: false,
  }, admin);
  assert.equal(guestPolicyOff.status, 200);
  assert.equal(guestPolicyOff.body.outsideLinkPreviewsWithGuests, false);

  const guestPreview = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: guestSpaceId,
  }, ada);
  assert.deepEqual(guestPreview.body, { preview: null });

  // Internal space still previews while guest space is refused.
  const internalPreview = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, ada);
  assert.equal(internalPreview.body.preview?.title, "Aurora Borealis Release");

  // 26b. Blocked domain refuses previewing.
  await srv.capability("chat.policy.update", {
    linkPreviewBlockedDomains: ["public-example.org"],
  }, admin);
  const blockedRes = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, ada);
  assert.deepEqual(blockedRes.body, { preview: null });
  await srv.capability("chat.policy.update", { linkPreviewBlockedDomains: [] }, admin);

  // 26c. Personal preference toggle turns off outside previews for Ada alone while Bob still gets previews.
  const adaPrefOff = await srv.capability("chat.preference.update", { outsideLinkPreviews: false }, ada);
  assert.equal(adaPrefOff.status, 200);
  assert.equal(adaPrefOff.body.outsideLinkPreviews, false);

  assert.equal((await srv.capability("chat.link.read", { url }, ada)).status, 403);
  const adaPersonalRefused = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, ada);
  assert.deepEqual(adaPersonalRefused.body, { preview: null });

  const bobStillAllowed = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, bob);
  assert.equal(bobStillAllowed.body.preview?.title, "Aurora Borealis Release");

  await srv.capability("chat.preference.update", { outsideLinkPreviews: true }, ada);

  // 26d. Turning organization outsideLinkPreviews off leaves links plain on both preview & send.
  const orgOff = await srv.capability("chat.policy.update", {
    outsideLinkPreviews: false,
    linkCardsWorkspace: false,
    linkPreviewCacheMinutes: 30,
  }, admin);
  assert.equal(orgOff.status, 200);
  assert.equal(orgOff.body.outsideLinkPreviews, false);
  assert.equal(orgOff.body.linkCardsWorkspace, false);
  assert.equal(orgOff.body.linkPreviewCacheMinutes, 30);
  const policyEvents = await srv.database.work.outbox.list({ workspace: "default", type: "chat.policy.changed", limit: 20 });
  assert.ok(
    policyEvents.some((ev) => Array.isArray((ev.data as { keys?: string[] }).keys) && (ev.data as { keys: string[] }).keys.includes("chat.linkPreviews.outside")),
    "updating link preview policy publishes chat.policy.changed",
  );

  const policyRead = await srv.capability("chat.policy.get", {}, admin);
  assert.equal(policyRead.status, 200);
  assert.equal(policyRead.body.outsideLinkPreviews, false);
  assert.equal(policyRead.body.linkCardsWorkspace, false);

  const offPreview = await srv.capability("chat.link.preview", {
    url: "https://docs.public-example.org/release-notes",
    conversation: spaceId,
  }, ada);
  assert.deepEqual(offPreview.body, { preview: null });

  // Even if a client sends a previously fetched linkPreview object while org policy is off, server strips it.
  const sentWhileOff = await srv.capability("chat.message.send", {
    conversation: spaceId,
    text: "Link while policy off https://docs.public-example.org/release-notes",
    linkPreview: bobStillAllowed.body.preview,
  }, bob);
  assert.equal(sentWhileOff.status, 200);
  assert.equal(sentWhileOff.body.linkPreview, undefined);
}

test("LK4 outside link previews on SQLite (HTTP & MCP; CHAT-131 to CHAT-133, scenarios 24-26)", async (t) => {
  await runSuite(t, "sqlite");
});

test("LK4 outside link previews on PostgreSQL (HTTP & MCP; CHAT-131 to CHAT-133, scenarios 24-26)", async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  await runSuite(t, "postgres", url);
});
