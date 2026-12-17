import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { CHAT_REPOSITORY, type ChatRepository } from "@open-workspace/chat-server/repository";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * CL3 Integration tests (CHAT-012, CHAT-070, CHAT-153 to CHAT-156; Acceptance CHAT-AT-153 to CHAT-AT-156)
 * across HTTP and MCP on BOTH SQLite and PostgreSQL:
 *   1. Classified search (type-only & combined keyword+type, pagination dedup, cursor binding, per-reader Drive access,
 *      non-link code blocks, bounded resumable classification backfill)
 *   2. Personal conversation pinning independent of starring + ordering (`self` -> pinned DESC -> unpinned DESC)
 *      + verification of reused mute, global notification pause, group leave, and space manager removal rights
 *   3. Server-side personal history clear across every read surface + inbox sync event + other member untouched
 *   4. Independent admin edit/delete switches & age windows with exact millisecond boundary clocks + manager moderation
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

type SearchMessageType = "text" | "image" | "video" | "link" | "file";

interface ChatPolicyView {
  messageEditEnabled: boolean;
  messageEditWindowMinutes: number;
  messageDeleteEnabled: boolean;
  messageDeleteWindowMinutes: number;
}

interface ConversationView {
  id: string;
  kind: string;
  name?: string;
  starred?: boolean;
  pinned?: boolean;
  pinnedAt?: number;
  muted?: boolean;
  unread: number;
  clearedBeforePosition?: number;
  last?: { id: string; position?: number };
  messageWindows?: {
    editEnabled: boolean;
    editWindowMinutes: number;
    deleteEnabled: boolean;
    deleteWindowMinutes: number;
  };
}

interface ChatMessage {
  id: string;
  conversation: string;
  position: number;
  sentAt: number;
  text: string;
  notice?: { kind: string };
  quote?: { state: string };
}

interface ErrorPayload {
  code?: string;
  message?: string;
  detail?: {
    reason?: string;
    windowMinutes?: number;
    resolution?: string;
    request?: { id: string };
  };
}

interface SearchResultView {
  results: ChatMessage[];
  cursor?: string;
}

interface LocateView {
  conversation: string;
  thread: string;
  message: string;
  reason?: string;
}

// Keep the embedded database available until the API's own cleanup finishes.
let pg: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
after(() => pg?.stop());

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: CL3 classified search, pinning, personal clear, and edit/delete windows (CHAT-AT-153 to CHAT-AT-156)`, { timeout: 180_000 }, async (t) => {
    pg = engine === "postgres" ? await startTestPostgres() : undefined;

    let clockMs = Date.now();
    let events!: Events;
    let tasks!: Tasks;
    let chat!: ChatRepository;
    const published: { type: string; subject?: string; data: Record<string, unknown> }[] = [];

    const fixture: ServerModule = {
      manifest: {
        id: "cl3fixture",
        version: "0.1.0",
        platform: PLATFORM_API,
        testing: true,
        provides: [TIME],
        requires: [EVENTS, TASKS, CHAT_REPOSITORY],
      },
      async start(_host, services) {
        events = services.get(EVENTS);
        tasks = services.get(TASKS);
        chat = services.get(CHAT_REPOSITORY);
        services.provide(TIME, { now: () => new Date(clockMs).toISOString() } as never);
        events.subscribe({
          name: "cl3fixture.capture",
          types: ["chat.preference.changed", "chat.conversation.cleared", "chat.policy.changed"],
          async handle(event) {
            published.push({ type: event.type, subject: event.subject, data: event.data as Record<string, unknown> });
          },
        });
        return { status: () => ({ ready: true }) };
      },
    };

    const server = await accountsServer(t, {
      WORKSPACE_URL: "https://workspace.test",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,cl3fixture",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture]);

    const { database } = server;
    const sessionMs = 30 * DAY_MS;

    // Ada = org owner/admin & space manager; Bob = regular member; Carol = regular member.
    const ada = await server.person("ada", "owner", "default", sessionMs);
    const bob = await server.person("bob", "member", "default", sessionMs);
    const carol = await server.person("carol", "member", "default", sessionMs);
    await database.accounts.putUser({ id: "ada", name: "Ada Lovelace", email: "ada@example.com" }, clockMs, true);
    await database.accounts.putUser({ id: "bob", name: "Bob Smith", email: "bob@example.com" }, clockMs, true);
    await database.accounts.putUser({ id: "carol", name: "Carol Diaz", email: "carol@example.com" }, clockMs, true);

    async function callHttp(capability: string, input: object, who: Headers) {
      const res = await server.capability(capability, input, who);
      return { status: res.status, body: res.body as unknown, error: res.status >= 400 };
    }
    async function okHttp<T>(capability: string, input: object, who: Headers): Promise<T> {
      const res = await callHttp(capability, input, who);
      assert.equal(res.error, false, `HTTP ${capability} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    }
    async function callMcp(capability: string, input: object, who: Headers) {
      const res = await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
      const result = res.body?.result;
      if (!result) return { error: true, body: res.body as ErrorPayload };
      const text = (result.content as { text: string }[]).map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { error: Boolean(result.isError), body: (result.structuredContent ?? parsed) as ErrorPayload };
    }
    async function okMcp<T>(capability: string, input: object, who: Headers): Promise<T> {
      let res = await callMcp(capability, input, who);
      if (res.error) {
        const detail = res.body?.detail;
        if (detail?.resolution === "approve_yourself" && detail.request?.id) {
          await okHttp("workspace.request.decide", { id: detail.request.id, decision: "approve" }, ada);
          res = await callMcp(capability, input, who);
        }
      }
      assert.equal(res.error, false, `MCP ${capability} failed: ${JSON.stringify(res.body)}`);
      return res.body as T;
    }

    const flush = async (passes = 4) => {
      for (let i = 0; i < passes; i++) {
        await events.dispatch();
        await tasks.tick();
        await tasks.idle();
      }
    };
    const untilFlush = async <T>(read: () => T | undefined | false, what: string, maxPasses = 60): Promise<T> => {
      for (let i = 0; i < maxPasses; i++) {
        await events.dispatch();
        await tasks.tick();
        await tasks.idle();
        const value = read();
        if (value) return value;
      }
      assert.fail(`Timed out waiting for ${what}`);
    };

    // Enable MCP administration so admin policy capabilities work over MCP too.
    const settingsList = await okHttp<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const mcpAdminVer = settingsList.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
    await okHttp("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpAdminVer }, ada);
    // A personal clear is about what was told before it: the organization tells a mention at once here, since this
    // test's clock stands still and a held mention would never come due (the delay has its own tests, mention-delay.test.ts).
    await okHttp("admin.setting.change", { key: "notifications.mention.delaySeconds", value: 0, expectedVersion: 0 }, ada);

    const adaMcp = await server.app("CL3 Ada MCP", ada, "read write administer", "default", undefined, { trust: "PT8H" });
    const bobMcp = await server.app("CL3 Bob MCP", bob, "read write", "default", undefined, { trust: "PT8H" });

    await t.test("CA11: thread lists and grouped reply search respect resolution, personal follows and history", async () => {
      const { id: conversation } = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Design", people: ["bob"] }, ada);
      const send = (text: string, thread?: string) => okHttp<ChatMessage>("chat.message.send", { conversation, text, thread }, ada);
      const root = await send("New navigation");
      await send("CA11needle outside a thread");
      const hit = await send("CA11needle inside a thread", root.id);
      const done = await send("Earlier feedback");
      await send("CA11needle resolved", done.id);
      await okHttp("chat.thread.resolve", { conversation, thread: done.id }, ada);
      await okHttp("chat.thread.follow", { conversation, thread: root.id, following: true }, bob);
      await flush();
      const filters = { conversation, resolution: "open", followedOnly: true, unreadOnly: true };
      const search = { ...filters, query: "CA11needle", groupBy: "thread" };
      const list = await okHttp<ChatMessage[]>("chat.thread.list", filters, bob);
      assert.deepEqual(list.map(row => row.id), [root.id]);
      assert.deepEqual(await okMcp("chat.thread.list", filters, bobMcp.headers), list);
      const found = await okHttp<{ results: (ChatMessage & { threadMatch?: { id: string; text: string; sender?: string } })[] }>("chat.message.search", search, bob);
      assert.deepEqual(found.results.map(row => [row.id, row.threadMatch]), [[root.id, { id: hit.id, text: hit.text, sender: "ada" }]]);
      assert.deepEqual(await okMcp("chat.message.search", search, bobMcp.headers), found);
      const resolved = await okHttp<SearchResultView>("chat.message.search", { conversation, query: "CA11needle", groupBy: "thread", resolution: "resolved" }, bob);
      assert.deepEqual(resolved.results.map(row => row.id), [done.id]);
      assert.equal((await callHttp("chat.message.search", search, carol)).error, true);
      await okHttp("chat.conversation.clear", { conversation }, bob);
      assert.deepEqual(await okHttp("chat.thread.list", { conversation }, bob), []);
      assert.deepEqual(await okHttp("chat.message.search", search, bob), { results: [] });
    });

    await t.test("CHAT-174: HTTP and MCP share read receipts and enforce the same personal and organization choices", async () => {
      const room = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Read receipts", people: ["bob"] }, ada);
      const conversation = room.id;
      const message = await okHttp<ChatMessage>("chat.message.send", { conversation, text: "Receipt check" }, ada);
      const input = { conversation, messages: [message.id] };
      await okHttp("chat.read.mark", { conversation, message: message.id }, bob);
      const page = await okHttp<{ readers: { id: string }[] }>("chat.receipt.list", input, ada);
      assert.deepEqual(page.readers.map(reader => reader.id), ["bob"]);
      assert.deepEqual(await okMcp("chat.receipt.list", input, adaMcp.headers), page);
      const summary = { ...input, summary: true };
      const expected = { disabled: false, seen: [], readers: [], counts: [{ message: message.id, count: 1 }] };
      assert.deepEqual(await okHttp("chat.receipt.list", summary, ada), expected);
      assert.deepEqual(await okMcp("chat.receipt.list", summary, adaMcp.headers), expected);
      await okHttp("chat.preference.update", { readReceipts: false }, bob);
      assert.deepEqual(await okMcp("chat.receipt.list", input, adaMcp.headers), { disabled: false, readers: [], seen: [] });
      await okHttp("chat.policy.update", { readReceipts: "on" }, ada);
      assert.equal((await callMcp("chat.preference.update", { readReceipts: true }, bobMcp.headers)).error, true);
      await okHttp("chat.policy.update", { readReceipts: "personal" }, ada);
      assert.equal((await okHttp<{ readReceipts: boolean }>("chat.preference.update", {}, bob)).readReceipts, false);
      await okHttp("chat.preference.update", { readReceipts: true }, bob);
    });

    // =========================================================================
    // 1. Classified search & bounded resumable backfill (CHAT-070, CHAT-153, CHAT-AT-153)
    // =========================================================================
    await t.test("1. Classified search, per-reader Drive access, pagination, and resumable backfill (CHAT-AT-153)", async () => {
      const searchSpace = await okHttp<ConversationView>("chat.conversation.create", {
        kind: "space",
        name: "CL3 Classified Search",
        people: ["bob"],
      }, ada);

      // Put Drive files: shared image/video/pdf + private image/video (not shared with Bob).
      const putUpload = async (name: string, mediaType: string) => {
        const id = randomUUID();
        await database.files.put("default", "ada", {
          id, name, kind: "upload", mediaType, size: 128, parentId: null, createdAt: clockMs, modifiedAt: clockMs,
        });
        return id;
      };
      const sharedImg = await putUpload("architecture.png", "image/png");
      const privateImg = await putUpload("secret-board.png", "image/png");
      const sharedVid = await putUpload("walkthrough.mp4", "video/mp4");
      const privateVid = await putUpload("confidential-clip.mp4", "video/mp4");
      const sharedPdf = await putUpload("launch-spec.pdf", "application/pdf");

      await okHttp("chat.file.grant", {
        conversation: searchSpace.id,
        files: [sharedImg, sharedVid, sharedPdf],
        to: "conversation",
        role: "viewer",
      }, ada);

      // Reject search when neither query nor type is supplied.
      assert.equal((await callHttp("chat.message.search", { query: "   " }, ada)).status, 400);
      assert.equal((await callMcp("chat.message.search", {}, adaMcp.headers)).error, true);

      const t0 = clockMs;
      clockMs = t0 + 1_000;
      const mPlain = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token plain planning message",
      }, ada);

      clockMs = t0 + 2_000;
      const mCodeUrl = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token code snippet ```https://not-a-link.test``` and `https://inline-code.test`",
      }, bob);

      clockMs = t0 + 3_000;
      const mLink1 = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token check https://openworkspace.test/release-one",
      }, ada);

      clockMs = t0 + 4_000;
      const mLink2 = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token mirror https://openworkspace.test/release-two",
      }, bob);

      clockMs = t0 + 5_000;
      const mSharedImg = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token public diagram",
        files: [sharedImg],
      }, ada);

      clockMs = t0 + 6_000;
      const mPrivateImg = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token restricted diagram",
        files: [privateImg],
      }, ada);

      clockMs = t0 + 7_000;
      const mSharedVid = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token public walkthrough",
        files: [sharedVid],
      }, ada);

      clockMs = t0 + 8_000;
      const mPrivateVid = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token restricted clip",
        files: [privateVid],
      }, ada);

      clockMs = t0 + 9_000;
      const mSharedPdf = await okHttp<ChatMessage>("chat.message.send", {
        conversation: searchSpace.id,
        text: "cl3token launch pdf",
        files: [sharedPdf],
      }, ada);

      // Type-only browsing over HTTP and MCP for all 5 types.
      const adaLinks = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "link" }, ada);
      assert.deepEqual(adaLinks.results.map((m) => m.id), [mLink2.id, mLink1.id], "code-only URLs must not classify as links");

      const adaLinksMcp = await okMcp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "link" }, adaMcp.headers);
      assert.deepEqual(adaLinksMcp.results.map((m) => m.id), [mLink2.id, mLink1.id]);

      const adaText = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "text" }, ada);
      assert.deepEqual(adaText.results.map((m) => m.id), [mLink2.id, mLink1.id, mCodeUrl.id, mPlain.id]);

      const adaImages = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "image" }, ada);
      assert.deepEqual(adaImages.results.map((m) => m.id), [mPrivateImg.id, mSharedImg.id]);

      const adaVideos = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "video" }, ada);
      assert.deepEqual(adaVideos.results.map((m) => m.id), [mPrivateVid.id, mSharedVid.id]);

      const adaFiles = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "file" }, ada);
      assert.deepEqual(adaFiles.results.map((m) => m.id), [mSharedPdf.id]);

      // Per-reader Drive access enforcement: Bob must NEVER see restricted image/video matches in type-only OR combined search!
      const bobImages = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "image" }, bob);
      assert.deepEqual(bobImages.results.map((m) => m.id), [mSharedImg.id]);
      const bobImagesCombined = await okMcp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, query: "cl3token", type: "image" }, bobMcp.headers);
      assert.deepEqual(bobImagesCombined.results.map((m) => m.id), [mSharedImg.id]);
      const bobVideos = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "video" }, bob);
      assert.deepEqual(bobVideos.results.map((m) => m.id), [mSharedVid.id]);

      // Granting Bob access to privateImg immediately makes it visible in Bob's image search.
      await okHttp("chat.file.grant", { conversation: searchSpace.id, files: [privateImg], to: "conversation", role: "viewer" }, ada);
      const bobImagesAfterGrant = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "image" }, bob);
      assert.deepEqual(bobImagesAfterGrant.results.map((m) => m.id), [mPrivateImg.id, mSharedImg.id]);

      // Pagination & deduplication with limit=1 + cursor bound to type.
      const page1 = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "link", limit: 1 }, ada);
      assert.equal(page1.results.length, 1);
      assert.equal(page1.results[0].id, mLink2.id);
      assert.ok(page1.cursor, "first page returns continuation cursor");

      // Reusing cursor with a different type MUST be rejected.
      assert.equal((await callHttp("chat.message.search", { conversation: searchSpace.id, type: "image", cursor: page1.cursor, limit: 1 }, ada)).status, 400);

      const page2 = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "link", cursor: page1.cursor, limit: 1 }, ada);
      assert.equal(page2.results.length, 1);
      assert.equal(page2.results[0].id, mLink1.id);
      assert.notEqual(page1.results[0].id, page2.results[0].id);

      // Combined keyword + type + sender + date window filters.
      const bobLinksOnly = await okHttp<SearchResultView>("chat.message.search", {
        conversation: searchSpace.id,
        query: "cl3token",
        type: "link",
        sender: "bob",
        after: t0 + 3_500,
        before: t0 + 4_500,
      }, ada);
      assert.deepEqual(bobLinksOnly.results.map((m) => m.id), [mLink2.id]);

      // Editing a plain message to add a URL updates its classification immediately!
      clockMs = t0 + 10_000;
      await okHttp("chat.message.edit", {
        conversation: searchSpace.id,
        message: mPlain.id,
        text: "cl3token edited with https://openworkspace.test/added-link",
      }, ada);
      const linksAfterEdit = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type: "link" }, ada);
      assert.ok(linksAfterEdit.results.some((m) => m.id === mPlain.id), "edited message gains hasLink flag");

      // Bounded resumable backfill on real SQLite / PostgreSQL:
      // Reset classified_at & flags on 5 messages to simulate pre-CL3 rows.
      const toBackfill = [mPlain.id, mLink1.id, mSharedImg.id, mSharedVid.id, mSharedPdf.id];
      for (const id of toBackfill) {
        const stored = (await database.chat.message("default", id))!;
        await database.chat.putMessage({
          ...stored,
          hasImage: false,
          hasVideo: false,
          hasLink: false,
          hasFile: false,
          classifiedAt: undefined,
        });
      }
      assert.equal((await database.chat.unclassifiedMessages("default", 20)).length, 5);

      // Before backfill: combined keyword + type search still finds unclassified rows via live fallback!
      const liveFallbackPdf = await okHttp<SearchResultView>("chat.message.search", {
        conversation: searchSpace.id, query: "cl3token", type: "file",
      }, ada);
      assert.deepEqual(liveFallbackPdf.results.map((m) => m.id), [mSharedPdf.id]);

      // Run bounded resumable backfill task in batches of 2 (5 -> 3 -> 1 -> 0).
      const runBatch = async (batchIndex: number) => {
        await tasks.enqueue("chat.classification.backfill", { limit: 2 }, {
          workspace: "default",
          role: "owner",
          actor: { id: "ada", name: "Ada Lovelace", kind: "person" },
          scopes: ["read", "write"],
          channel: "automation",
          requestId: `backfill-${engine}-${batchIndex}`,
        });
        await flush(2);
      };
      await runBatch(1);
      assert.equal((await database.chat.unclassifiedMessages("default", 20)).length, 3);
      await runBatch(2);
      assert.equal((await database.chat.unclassifiedMessages("default", 20)).length, 1);
      await runBatch(3);
      assert.equal((await database.chat.unclassifiedMessages("default", 20)).length, 0);

      // After backfill: type-only search finds every backfilled row cleanly!
      for (const [type, expectedId] of [
        ["image", mSharedImg.id],
        ["video", mSharedVid.id],
        ["file", mSharedPdf.id],
        ["link", mPlain.id],
      ] as [SearchMessageType, string][]) {
        const found = await okHttp<SearchResultView>("chat.message.search", { conversation: searchSpace.id, type }, ada);
        assert.ok(found.results.some((m) => m.id === expectedId), `backfilled ${type} message ${expectedId} found`);
      }
    });

    // =========================================================================
    // 2. Personal conversation pinning + reused controls (CHAT-154, CHAT-AT-154)
    // =========================================================================
    await t.test("2. Personal pinning independent of starring, ordering, and reused mute/pause/leave/removal (CHAT-AT-154)", async () => {
      const s1 = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Pin Space One", people: ["bob", "carol"] }, ada);
      const s2 = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Pin Space Two", people: ["bob"] }, ada);
      const s3 = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Pin Space Three", people: ["bob"] }, ada);
      const selfConv = await okHttp<ConversationView>("chat.conversation.self", {}, ada);

      clockMs += 1_000;
      await okHttp("chat.message.send", { conversation: s1.id, text: "First activity" }, ada);
      clockMs += 1_000;
      await okHttp("chat.message.send", { conversation: s2.id, text: "Second activity" }, ada);
      clockMs += 1_000;
      await okHttp("chat.message.send", { conversation: s3.id, text: "Third activity" }, ada);
      clockMs += 1_000;
      await okHttp("chat.message.send", { conversation: selfConv.id, text: "Personal note to self" }, ada);

      // Pin s1 first, then pin s2 later (so s2 has a newer pinnedAt); star s3 without pinning it.
      const beforePrefEvents = published.filter((e) => e.type === "chat.preference.changed").length;
      clockMs += 1_000;
      await okHttp("chat.preference.update", { conversation: s1.id, pinned: true }, ada);
      clockMs += 1_000;
      await okMcp("chat.preference.update", { conversation: s2.id, pinned: true }, adaMcp.headers);
      clockMs += 1_000;
      await okHttp("chat.preference.update", { conversation: s3.id, starred: true }, ada);
      await untilFlush(
        () => published.filter((e) => e.type === "chat.preference.changed").length >= beforePrefEvents + 3,
        "chat.preference.changed events",
      );

      // Order for Ada: self first, then pinned DESC (s2, s1), then unpinned by lastActivityAt DESC (s3 before earlier spaces).
      const adaList = await okHttp<ConversationView[]>("chat.conversation.list", {}, ada);
      const subset = adaList.filter((c) => [selfConv.id, s1.id, s2.id, s3.id].includes(c.id));
      assert.deepEqual(subset.map((c) => c.id), [selfConv.id, s2.id, s1.id, s3.id]);
      const s1View = subset.find((c) => c.id === s1.id)!;
      const s2View = subset.find((c) => c.id === s2.id)!;
      const s3View = subset.find((c) => c.id === s3.id)!;
      assert.equal(s1View.pinned, true);
      assert.equal(s1View.starred, false);
      assert.equal(s2View.pinned, true);
      assert.ok((s2View.pinnedAt ?? 0) > (s1View.pinnedAt ?? 0));
      assert.equal(s3View.pinned, false);
      assert.equal(s3View.starred, true);

      // Starred filter returns only s3 (pinning did NOT star s1/s2).
      const adaStarred = await okHttp<ConversationView[]>("chat.conversation.list", { starred: true }, ada);
      assert.deepEqual(adaStarred.map((c) => c.id), [s3.id]);

      // Bob's order is unaffected by Ada's personal pins.
      const bobList = await okHttp<ConversationView[]>("chat.conversation.list", {}, bob);
      const bobSubset = bobList.filter((c) => [s1.id, s2.id, s3.id].includes(c.id));
      assert.deepEqual(bobSubset.map((c) => c.id), [s3.id, s2.id, s1.id]);
      assert.equal(bobSubset.every((c) => !c.pinned), true);

      // Unpinning s2 restores it to unpinned order while keeping star state independent.
      await okHttp("chat.preference.update", { conversation: s2.id, pinned: false, starred: true }, ada);
      const adaListAfterUnpin = await okHttp<ConversationView[]>("chat.conversation.list", {}, ada);
      const subsetAfterUnpin = adaListAfterUnpin.filter((c) => [selfConv.id, s1.id, s2.id, s3.id].includes(c.id));
      assert.deepEqual(subsetAfterUnpin.map((c) => c.id), [selfConv.id, s1.id, s3.id, s2.id]);
      assert.equal(subsetAfterUnpin.find((c) => c.id === s2.id)?.pinned, false);
      assert.equal(subsetAfterUnpin.find((c) => c.id === s2.id)?.starred, true);

      // Reused controls verification:
      // (a) Per-conversation mute suppresses notifications while preserving unread state.
      const dm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, ada);
      await okHttp("chat.preference.update", { conversation: dm.id, muted: true }, bob);
      const beforeMuteNotifs = (await okHttp<{ id: string; read?: boolean }[]>("chat.notification.list", {}, bob)).filter((n) => !n.read).length;
      clockMs += 1_000;
      await okHttp("chat.message.send", { conversation: dm.id, text: "Muted DM ping" }, ada);
      const afterMuteNotifs = (await okHttp<{ id: string; read?: boolean }[]>("chat.notification.list", {}, bob)).filter((n) => !n.read).length;
      assert.equal(afterMuteNotifs, beforeMuteNotifs, "muted conversation creates no new notification");
      const bobDmView = await okHttp<ConversationView>("chat.conversation.get", { conversation: dm.id }, bob);
      assert.equal(bobDmView.muted, true);
      assert.ok(bobDmView.unread >= 1, "muted conversation still tracks unread count");

      // (b) Global notification pause (`pausedUntil`) suppresses notifications and resumes cleanly with null.
      const paused = await okHttp<{ pausedUntil: number | null }>("chat.preference.update", { pausedUntil: clockMs + 60 * MINUTE_MS }, bob);
      assert.equal(paused.pausedUntil, clockMs + 60 * MINUTE_MS);
      const resumed = await okMcp<{ pausedUntil: number | null }>("chat.preference.update", { pausedUntil: null }, bobMcp.headers);
      assert.equal(resumed.pausedUntil, null);

      // (c) Group leave (`chat.conversation.leave`) removes caller and blocks further reads.
      const group = await okHttp<ConversationView>("chat.conversation.create", { kind: "group", people: ["bob", "carol"] }, ada);
      await okHttp("chat.message.send", { conversation: group.id, text: "Group hello" }, ada);
      const left = await okHttp<{ conversation: string; member: boolean }>("chat.conversation.leave", { conversation: group.id }, carol);
      assert.equal(left.member, false);
      assert.equal((await callHttp("chat.message.list", { conversation: group.id }, carol)).status, 404);

      // (d) Space manager member removal (`chat.member.remove`): regular member refused (403), manager succeeds.
      assert.equal((await callHttp("chat.member.remove", { conversation: s1.id, user: "carol" }, bob)).status, 403);
      const removedMember = await okHttp<{ conversation: string; user: string; member: boolean }>(
        "chat.member.remove", { conversation: s1.id, user: "carol" }, ada,
      );
      assert.equal(removedMember.member, false);
      assert.equal((await callHttp("chat.message.list", { conversation: s1.id }, carol)).status, 404);
    });

    // =========================================================================
    // 3. Server-side personal history clear (CHAT-155, CHAT-AT-155)
    // =========================================================================
    await t.test("3. Server-side personal history clear hides pre-clear history on all read surfaces and syncs via inbox event (CHAT-AT-155)", async () => {
      const clearSpace = await okHttp<ConversationView>("chat.conversation.create", {
        kind: "space", name: "CL3 Clear Space", people: ["bob"],
      }, ada);
      const fileId = randomUUID();
      await database.files.put("default", "ada", {
        id: fileId, name: "brief.pdf", kind: "upload", mediaType: "application/pdf", size: 64, parentId: null, createdAt: clockMs, modifiedAt: clockMs,
      });
      await okHttp("chat.file.grant", { conversation: clearSpace.id, files: [fileId], to: "conversation", role: "viewer" }, ada);

      const bobMention = {
        ref: { kind: "person" as const, id: "bob", resource: { workspace: "default", type: "chat.conversation", id: clearSpace.id } },
        start: 0,
        length: "@Bob Smith".length,
      };
      clockMs += 1_000;
      const m1 = await okHttp<ChatMessage>("chat.message.send", {
        conversation: clearSpace.id,
        text: "@Bob Smith pre-clear root clearneedle",
        mentions: [bobMention],
        files: [fileId],
      }, ada);
      clockMs += 1_000;
      const r1 = await okHttp<ChatMessage>("chat.message.send", {
        conversation: clearSpace.id,
        thread: m1.id,
        text: "@Bob Smith pre-clear thread reply clearneedle",
        mentions: [bobMention],
      }, ada);

      // Before clear: Bob has unread count > 0 and pending chat notifications.
      const bobBefore = await okHttp<ConversationView>("chat.conversation.get", { conversation: clearSpace.id }, bob);
      assert.ok(bobBefore.unread >= 1);
      assert.equal(bobBefore.last?.id, m1.id);
      const bobNotifsBefore = (await okHttp<{ id: string; conversation: string; read?: boolean }[]>("chat.notification.list", {}, bob)).filter((n) => !n.read);
      assert.ok(bobNotifsBefore.some((n) => n.conversation === clearSpace.id));

      // Bob clears his own history via HTTP.
      const clearedEventsBefore = published.filter((e) => e.type === "chat.conversation.cleared").length;
      const cleared = await okHttp<{ conversation: string; clearedBeforePosition: number }>(
        "chat.conversation.clear", { conversation: clearSpace.id }, bob,
      );
      assert.equal(cleared.conversation, clearSpace.id);
      assert.ok(cleared.clearedBeforePosition >= r1.position, "clear floor covers both timeline and thread replies");
      const clearedEvent = await untilFlush(
        () => published.filter((e) => e.type === "chat.conversation.cleared").slice(clearedEventsBefore)[0],
        "chat.conversation.cleared event",
      );
      assert.equal(clearedEvent.subject, "bob");
      assert.equal(clearedEvent.data.conversation, clearSpace.id);
      assert.equal(clearedEvent.data.clearedBeforePosition, cleared.clearedBeforePosition);

      // Every Bob read surface hides pre-clear history and clears unread immediately!
      const bobConvList = await okHttp<ConversationView[]>("chat.conversation.list", {}, bob);
      const bobConvAfter = bobConvList.find((c) => c.id === clearSpace.id)!;
      assert.equal(bobConvAfter.last, undefined, "list preview omits pre-clear last message");
      assert.equal(bobConvAfter.unread, 0);
      assert.equal(bobConvAfter.clearedBeforePosition, cleared.clearedBeforePosition);

      const bobNotifsAfter = (await okHttp<{ id: string; conversation: string; read?: boolean }[]>("chat.notification.list", {}, bob)).filter((n) => !n.read);
      assert.equal(bobNotifsAfter.some((n) => n.conversation === clearSpace.id), false, "pending notifications cleared immediately");

      assert.equal((await callHttp("chat.message.get", { conversation: clearSpace.id, message: m1.id }, bob)).status, 404);
      assert.equal((await okHttp<LocateView>("chat.message.locate", { conversation: clearSpace.id, message: m1.id }, bob)).message, "missing");
      assert.deepEqual((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: clearSpace.id }, bob)).messages, []);
      assert.deepEqual(await okHttp<ChatMessage[]>("chat.thread.list", { conversation: clearSpace.id, filter: "all" }, bob), []);
      assert.deepEqual(await okHttp<unknown[]>("chat.file.list", { conversation: clearSpace.id }, bob), []);
      assert.deepEqual((await okHttp<SearchResultView>("chat.message.search", { conversation: clearSpace.id, query: "clearneedle" }, bob)).results, []);
      assert.deepEqual((await okHttp<SearchResultView>("chat.message.search", { conversation: clearSpace.id, type: "file" }, bob)).results, []);

      // Ada retains FULL history on every surface!
      const adaListAfter = await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: clearSpace.id }, ada);
      assert.deepEqual(adaListAfter.messages.filter((m) => !m.notice).map((m) => m.id), [m1.id]);
      assert.equal((await okHttp<unknown[]>("chat.file.list", { conversation: clearSpace.id }, ada)).length, 1);
      assert.equal((await okHttp<SearchResultView>("chat.message.search", { conversation: clearSpace.id, query: "clearneedle" }, ada)).results.length, 2);

      // New message sent after clear quoting m1: Bob sees the new message with unavailable quote; Ada sees available quote!
      clockMs += 1_000;
      const mAfter = await okHttp<ChatMessage>("chat.message.send", {
        conversation: clearSpace.id,
        text: "Post-clear follow-up quoting earlier",
        quote: m1.id,
      }, ada);
      const bobAfterNew = await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: clearSpace.id }, bob);
      assert.deepEqual(bobAfterNew.messages.map((m) => m.id), [mAfter.id]);
      assert.deepEqual(bobAfterNew.messages[0].quote, { state: "unavailable" });
      const adaAfterNew = await okHttp<ChatMessage>("chat.message.get", { conversation: clearSpace.id, message: mAfter.id }, ada);
      assert.equal(adaAfterNew.quote?.state, "available");

      // Calling chat.conversation.clear over MCP advances clearedBeforePosition monotonically!
      const cleared2 = await okMcp<{ conversation: string; clearedBeforePosition: number }>(
        "chat.conversation.clear", { conversation: clearSpace.id }, bobMcp.headers,
      );
      assert.ok(cleared2.clearedBeforePosition >= mAfter.position);
      assert.ok(cleared2.clearedBeforePosition > cleared.clearedBeforePosition);
      assert.deepEqual((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: clearSpace.id }, bob)).messages, []);
    });

    // =========================================================================
    // 4. Independent admin edit/delete switches & age windows (CHAT-012, CHAT-156, CHAT-AT-156)
    // =========================================================================
    await t.test("4. Independent admin edit/delete switches, exact boundary windows, and window-free manager moderation (CHAT-AT-156)", async () => {
      // Defaults.
      const defaults = await okHttp<ChatPolicyView>("chat.policy.get", {}, ada);
      assert.equal(defaults.messageEditEnabled, true);
      assert.equal(defaults.messageEditWindowMinutes, 0);
      assert.equal(defaults.messageDeleteEnabled, true);
      assert.equal(defaults.messageDeleteWindowMinutes, 0);

      // Non-admin refused on HTTP & MCP; org-only fields refused with departmentId; bounds enforced.
      assert.equal((await callHttp("chat.policy.update", { messageEditEnabled: false }, bob)).status, 403);
      assert.equal((await callMcp("chat.policy.update", { messageDeleteEnabled: false }, bobMcp.headers)).error, true);
      assert.equal((await callHttp("chat.policy.update", { departmentId: "dept-1", messageEditEnabled: false }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", { messageEditWindowMinutes: -1 }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", { messageEditWindowMinutes: 10081 }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", { messageDeleteWindowMinutes: 10081 }, ada)).status, 400);

      const policySpace = await okHttp<ConversationView>("chat.conversation.create", {
        kind: "space", name: "CL3 Edit Delete Policy", people: ["bob"],
      }, ada);
      assert.deepEqual(policySpace.messageWindows, {
        editEnabled: true,
        editWindowMinutes: 0,
        deleteEnabled: true,
        deleteWindowMinutes: 0,
      });

      // (a) Independent edit switch OFF (delete still ON).
      await okMcp<ChatPolicyView>("chat.policy.update", {
        messageEditEnabled: false,
        messageEditWindowMinutes: 0,
        messageDeleteEnabled: true,
        messageDeleteWindowMinutes: 0,
      }, adaMcp.headers);

      const mEditOff = await okHttp<ChatMessage>("chat.message.send", { conversation: policySpace.id, text: "Cannot edit me" }, bob);
      const editRefusedHttp = await callHttp("chat.message.edit", { conversation: policySpace.id, message: mEditOff.id, text: "Try edit" }, bob);
      assert.equal(editRefusedHttp.status, 403);
      assert.equal((editRefusedHttp.body as ErrorPayload).code, "forbidden");
      assert.equal((editRefusedHttp.body as ErrorPayload).detail?.reason, "edit_disabled");

      const editRefusedMcp = await callMcp("chat.message.edit", { conversation: policySpace.id, message: mEditOff.id, text: "Try edit MCP" }, bobMcp.headers);
      assert.equal(editRefusedMcp.error, true);
      assert.equal(editRefusedMcp.body.detail?.reason, "edit_disabled");

      // Author delete still works while edit is disabled!
      const deletedWhileEditOff = await okHttp<{ removed: boolean }>("chat.message.remove", { conversation: policySpace.id, message: mEditOff.id }, bob);
      assert.equal(deletedWhileEditOff.removed, true);

      // (b) Edit age window = 5 minutes: exact boundary succeeds, +1ms refused!
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageEditEnabled: true,
        messageEditWindowMinutes: 5,
      }, ada);
      const mEditWin = await okHttp<ChatMessage>("chat.message.send", { conversation: policySpace.id, text: "Windowed edit" }, bob);
      clockMs = mEditWin.sentAt + 5 * MINUTE_MS;
      const editedAtBoundary = await okHttp<ChatMessage>("chat.message.edit", {
        conversation: policySpace.id, message: mEditWin.id, text: "Edited at exact 5m boundary",
      }, bob);
      assert.equal(editedAtBoundary.text, "Edited at exact 5m boundary");

      clockMs = mEditWin.sentAt + 5 * MINUTE_MS + 1;
      const editPastWindow = await callHttp("chat.message.edit", {
        conversation: policySpace.id, message: mEditWin.id, text: "Too late",
      }, bob);
      assert.equal(editPastWindow.status, 412);
      assert.equal((editPastWindow.body as ErrorPayload).code, "precondition_failed");
      assert.equal((editPastWindow.body as ErrorPayload).detail?.reason, "edit_window_passed");
      assert.equal((editPastWindow.body as ErrorPayload).detail?.windowMinutes, 5);

      // (c) Independent delete switch OFF (edit still ON) + window-free manager moderation preserved!
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageEditEnabled: true,
        messageEditWindowMinutes: 0,
        messageDeleteEnabled: false,
        messageDeleteWindowMinutes: 0,
      }, ada);
      const mDelOff = await okHttp<ChatMessage>("chat.message.send", { conversation: policySpace.id, text: "Author cannot delete" }, bob);
      const delRefusedHttp = await callHttp("chat.message.remove", { conversation: policySpace.id, message: mDelOff.id }, bob);
      assert.equal(delRefusedHttp.status, 403);
      assert.equal((delRefusedHttp.body as ErrorPayload).code, "forbidden");
      assert.equal((delRefusedHttp.body as ErrorPayload).detail?.reason, "delete_disabled");

      const delRefusedMcp = await callMcp("chat.message.remove", { conversation: policySpace.id, message: mDelOff.id }, bobMcp.headers);
      assert.equal(delRefusedMcp.error, true);
      assert.equal(delRefusedMcp.body.detail?.reason, "delete_disabled");

      // Author edit still works while delete is disabled!
      const editedWhileDelOff = await okHttp<ChatMessage>("chat.message.edit", {
        conversation: policySpace.id, message: mDelOff.id, text: "Edited while delete off",
      }, bob);
      assert.equal(editedWhileDelOff.text, "Edited while delete off");

      // Space manager (Ada) STILL moderates/removes Bob's message even when deleteEnabled is false!
      const modRemoved = await okHttp<{ removed: boolean }>("chat.message.remove", { conversation: policySpace.id, message: mDelOff.id }, ada);
      assert.equal(modRemoved.removed, true);

      // (d) Delete age window = 10 minutes: exact boundary succeeds, +1ms refused for author, manager still removes!
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageDeleteEnabled: true,
        messageDeleteWindowMinutes: 10,
      }, ada);
      const mDelOk = await okHttp<ChatMessage>("chat.message.send", { conversation: policySpace.id, text: "Delete at boundary" }, bob);
      const mDelLate = await okHttp<ChatMessage>("chat.message.send", { conversation: policySpace.id, text: "Delete past boundary" }, bob);

      clockMs = mDelOk.sentAt + 10 * MINUTE_MS;
      const delAtBoundary = await okHttp<{ removed: boolean }>("chat.message.remove", { conversation: policySpace.id, message: mDelOk.id }, bob);
      assert.equal(delAtBoundary.removed, true);

      clockMs = mDelLate.sentAt + 10 * MINUTE_MS + 1;
      const delPastWindow = await callHttp("chat.message.remove", { conversation: policySpace.id, message: mDelLate.id }, bob);
      assert.equal(delPastWindow.status, 412);
      assert.equal((delPastWindow.body as ErrorPayload).code, "precondition_failed");
      assert.equal((delPastWindow.body as ErrorPayload).detail?.reason, "delete_window_passed");
      assert.equal((delPastWindow.body as ErrorPayload).detail?.windowMinutes, 10);

      // Space manager Ada removes Bob's expired message cleanly with no window restriction!
      const modRemovedLate = await okHttp<{ removed: boolean }>("chat.message.remove", { conversation: policySpace.id, message: mDelLate.id }, ada);
      assert.equal(modRemovedLate.removed, true);

      // Reset policy to defaults.
      const reset = await okHttp<ChatPolicyView>("chat.policy.update", {
        messageEditEnabled: true,
        messageEditWindowMinutes: 0,
        messageDeleteEnabled: true,
        messageDeleteWindowMinutes: 0,
      }, ada);
      assert.equal(reset.messageEditEnabled, true);
      assert.equal(reset.messageDeleteEnabled, true);
    });

    await t.test("keyword search batches message bodies and rechecks membership, recalls and expiry before returning", async race => {
      const room = (name: string) => okHttp<ConversationView>("chat.conversation.create", { kind: "space", name, people: ["bob"] }, ada);
      const shared = await room("Shared search"), revoked = await room("Revoked search");
      const query = "tourmaline";
      const send = (conversation: string, text: string) =>
        okHttp<ChatMessage & { expiresAt?: number }>("chat.message.send", { conversation, text: query + " " + text }, ada);
      await okHttp("chat.policy.update", { messageTakeBack: "recall" }, ada);
      await okHttp("chat.conversation.history.set", { conversation: shared.id, historyEnabled: false }, ada);
      const expiring = await send(shared.id, "expires");
      assert.ok(expiring.expiresAt);
      await okHttp("chat.conversation.history.set", { conversation: shared.id, historyEnabled: true }, ada);
      clockMs = expiring.expiresAt - 1;
      const recalled = await send(shared.id, "recalled"), lost = await send(revoked.id, "lost access");
      const quoted = await okHttp<ChatMessage>("chat.message.send", { conversation: shared.id, text: "Original quoted text" }, ada);
      const keep = await okHttp<ChatMessage>("chat.message.send", { conversation: shared.id, text: query + " still visible", quote: quoted.id }, ada);
      const expected = [expiring, recalled, lost, keep].map(message => message.id);
      const before = await okHttp<SearchResultView>("chat.message.search", { query }, bob);
      assert.deepEqual(before.results.map(message => message.id).sort(), [...expected].sort());
      assert.equal(before.results.find(message => message.id === keep.id)?.quote?.state, "available");

      const originals = await chat.messagesById("default", expected);
      const unread = new Set(originals.map(message => message.eventId));
      const read = chat.providerEventsByIds.bind(chat);
      let scanning = false, largestBatch = 0;
      const candidates = chat.messagesByEvents.bind(chat);
      race.mock.method(chat, "messagesByEvents", async (workspace: string, ids: string[]) => {
        const rows = await candidates(workspace, ids);
        scanning = true;
        return rows;
      });
      let changed: Promise<void> | undefined;
      async function changeVisibility() {
        const removal = await okHttp<{ mode: string }>("chat.message.remove", { conversation: shared.id, message: recalled.id }, ada);
        assert.equal(removal.mode, "recall");
        await okHttp("chat.member.remove", { conversation: revoked.id, user: "bob" }, ada);
        clockMs = expiring.expiresAt!;
      }
      // Change the real sources after the provider has read every candidate body, while the search is still in flight.
      race.mock.method(chat, "providerEventsByIds", async (workspace: string, rooms: string | string[], ids: string[]) => {
        const rows = await read(workspace, rooms, ids);
        if (scanning && unread.size) {
          const remaining = unread.size;
          for (const row of rows) unread.delete(row.eventId);
          largestBatch = Math.max(largestBatch, remaining - unread.size);
          if (!unread.size) {
            changed = changeVisibility();
            await changed;
          }
        }
        return rows;
      });
      // The quoted message does not match the query. Recall it after its preview has been rendered for the surviving hit.
      const currentRows = chat.messagesById.bind(chat);
      let quoteRecall: Promise<{ mode: string }> | undefined;
      race.mock.method(chat, "messagesById", async (workspace: string, ids: string[]) => {
        if (!quoteRecall && ids.includes(keep.id)) {
          assert.ok(ids.includes(quoted.id), "the rendered quote is included in the final visibility check");
          quoteRecall = okHttp("chat.message.remove", { conversation: shared.id, message: quoted.id }, ada);
          await quoteRecall;
        }
        return currentRows(workspace, ids);
      });
      const result = await okHttp<SearchResultView>("chat.message.search", { query }, bob);
      assert.ok(changed, "the reader reached all four candidate bodies");
      await changed;
      assert.equal(largestBatch, expected.length, "the provider reads all four messages from both rooms together");
      assert.deepEqual(result.results.map(message => message.id), [keep.id]);
      assert.equal((await quoteRecall)?.mode, "recall");
      assert.deepEqual(result.results[0].quote, { state: "unavailable" });
      assert.equal(result.cursor, undefined);
    });

    for (const scenario of [
      { change: { state: "suspended" }, userId: "carol", reader: carol, filter: { query: "moonstone" } },
      { change: { role: "guest" }, userId: "bob", reader: bob, filter: { type: "text" } },
    ]) {
      await t.test("search withholds a fetched body when the reader becomes " + (scenario.change.state ?? scenario.change.role), async race => {
        const room = await okHttp<ConversationView>("chat.conversation.create", {
          kind: "space", name: "Members only", people: [scenario.userId], allowsGuests: false,
        }, ada);
        const sent = await okHttp<ChatMessage>("chat.message.send", { conversation: room.id, text: "moonstone" }, ada);
        const input = { conversation: room.id, ...scenario.filter };
        const search = () => okHttp<SearchResultView>("chat.message.search", input, scenario.reader);
        assert.deepEqual((await search()).results.map(message => message.id), [sent.id]);
        const original = await chat.message("default", sent.id);
        assert.ok(original);
        const read = chat.providerEventsByIds.bind(chat);
        let update: Promise<unknown> | undefined;
        race.mock.method(chat, "providerEventsByIds", async (workspace: string, roomId: string, ids: string[]) => {
          const rows = await read(workspace, roomId, ids);
          if (!update && rows.some(row => row.eventId === original.eventId)) {
            update = okHttp("organization.member.update", { userId: scenario.userId, ...scenario.change }, ada);
            await update;
          }
          return rows;
        });
        const result = await search();
        assert.ok(update, "the membership changed after the body was read");
        await update;
        assert.deepEqual(result.results, []);
        assert.equal(result.cursor, undefined);
      });
    }
  });
}
