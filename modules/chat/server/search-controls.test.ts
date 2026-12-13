import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Documents } from "@open-workspace/server-core/documents";
import { createResourceLinks } from "@open-workspace/server-core/resource-links";
import { classifyFileKind, classifyMessageContent, storedMatchesType } from "./classification.ts";
import { memoryChat } from "./memory.ts";
import { builtinChatProvider } from "./providers/builtin.ts";
import type { StoredMessage } from "./repository.ts";
import { chatSearch } from "./search.ts";
import { createChat } from "./service.ts";
import { chatSettingsOf } from "./settings.ts";
import { as, fakeDrive } from "./testing-setup.ts";

describe("chat classified search & resumable backfill (CL3; CHAT-070, CHAT-153)", () => {
  it("classifies file kinds by mediaType and filename fallback", () => {
    assert.equal(classifyFileKind({ name: "photo", kind: "upload", mediaType: "image/png" }), "image");
    assert.equal(classifyFileKind({ name: "clip", kind: "upload", mediaType: "video/mp4" }), "video");
    assert.equal(classifyFileKind({ name: "report.pdf", kind: "upload", mediaType: "application/pdf" }), "file");
    assert.equal(classifyFileKind({ name: "shot.webp", kind: "upload" }), "image");
    assert.equal(classifyFileKind({ name: "demo.mov", kind: "upload" }), "video");
    assert.equal(classifyFileKind({ name: "Budget", kind: "sheet" }), "file");
  });

  it("classifies links via link parser without matching code blocks or mentions", () => {
    const meta = new Map([
      ["img-1", { name: "diagram.png", kind: "upload", mediaType: "image/png" }],
      ["vid-1", { name: "walkthrough.mp4", kind: "upload", mediaType: "video/mp4" }],
      ["doc-1", { name: "Spec.pdf", kind: "upload", mediaType: "application/pdf" }],
    ]);
    const asStored = (flags: ReturnType<typeof classifyMessageContent>): StoredMessage => ({
      workspace: "acme",
      id: "m1",
      conversation: "c1",
      thread: "",
      eventId: "e1",
      position: 1,
      sender: "ada",
      sentAt: 1,
      mentions: [],
      everyone: false,
      files: [],
      ...flags,
      classifiedAt: 1,
    });

    const plain = classifyMessageContent({ text: "Plain discussion without links", mentions: [], everyone: false, files: [] }, meta);
    assert.deepEqual(plain, { hasImage: false, hasVideo: false, hasLink: false, hasFile: false });
    assert.equal(storedMatchesType(asStored(plain), "text"), true);
    assert.equal(storedMatchesType(asStored(plain), "link"), false);

    const codeOnly = classifyMessageContent({ text: "Check ```https://not-a-link.example.com``` and `https://inline.example.com`", mentions: [], everyone: false, files: [] }, meta);
    assert.equal(codeOnly.hasLink, false, "URLs inside fenced or inline code must not classify as links");
    assert.equal(storedMatchesType(asStored(codeOnly), "text"), true);
    assert.equal(storedMatchesType(asStored(codeOnly), "link"), false);

    const linked = classifyMessageContent({ text: "See https://openworkspace.test/docs/launch for details", mentions: [], everyone: false, files: [] }, meta);
    assert.equal(linked.hasLink, true);
    assert.equal(storedMatchesType(asStored(linked), "link"), true);
    assert.equal(storedMatchesType(asStored(linked), "text"), true);

    const mixed = classifyMessageContent({ text: "Look at https://openworkspace.test/a", mentions: [], everyone: false, files: ["img-1", "vid-1", "doc-1"] }, meta);
    assert.deepEqual(mixed, { hasImage: true, hasVideo: true, hasLink: true, hasFile: true });
    assert.equal(storedMatchesType(asStored(mixed), "image"), true);
    assert.equal(storedMatchesType(asStored(mixed), "video"), true);
    assert.equal(storedMatchesType(asStored(mixed), "link"), true);
    assert.equal(storedMatchesType(asStored(mixed), "file"), true);
    assert.equal(storedMatchesType(asStored(mixed), "text"), false);
  });

  it("reads a page across rooms once and keeps the same file's sharing details separate", async t => {
    const repository = memoryChat();
    const provider = builtinChatProvider({ repository });
    const settings = chatSettingsOf({ async value() { return undefined; }, async secret() { return undefined; } });
    const drive = fakeDrive();
    drive.add("plan", "ada", "Plan", ["grace"]);
    const resourceLinks = createResourceLinks("https://workspace.example");
    resourceLinks.register({
      declaration: { module: "drive", types: ["drive.file"], patterns: ["/d/:file"] },
      async resolve(_context, items) {
        return items.map(({ ref }) => ({
          ref, state: "ok", kind: "sheet", name: "Plan", summarize: false,
          owner: { id: "ada", name: "Ada", isCaller: true }, activity: { savedAt: 1 },
          reader: { role: "manager", canShare: true, canManage: true },
        }));
      },
    });
    const chat = createChat({ repository, provider, settings, documents: drive.documents, resourceLinks });
    const search = chatSearch(chat, repository, provider);
    const ada = as("ada");
    const first = await chat.create(ada, { kind: "space", name: "First", people: ["grace"] });
    const second = await chat.create(ada, { kind: "space", name: "Second", people: ["bob"] });
    const a = await chat.send(ada, { conversation: first.id, text: "weekly first", files: ["plan"] });
    await chat.send(as("grace"), { conversation: first.id, thread: a.id, text: "reply" });
    const b = await chat.send(ada, { conversation: second.id, text: "weekly second", files: ["plan"] });
    const reads = [
      t.mock.method(repository, "providerEventsByIds"), t.mock.method(repository, "threadDetails"),
      t.mock.method(repository, "messageDetails"),
      t.mock.method(resourceLinks, "resolve"), t.mock.method(drive.documents, "capabilities"),
    ];
    const separate = [
      t.mock.method(repository, "reactions"), t.mock.method(repository, "starredMessageIds"),
      t.mock.method(repository, "spaceMeetingsByMessages"), t.mock.method(repository, "forwardOrigins"),
      t.mock.method(repository, "pollsByMessages"), t.mock.method(repository, "surveysByMessages"),
    ];
    const page = await search(ada, { query: "weekly" });
    assert.deepEqual(page.results.map(message => {
      const card = message.files[0]?.card;
      return [message.id, message.replies?.replies, card?.state === "ok" && card.cannotOpen];
    }), [[b.id, 0, 1], [a.id, 1, 0]]);
    for (const read of reads) assert.equal(read.mock.callCount(), 1);
    for (const read of separate) assert.equal(read.mock.callCount(), 0);
    drive.files.get("plan")!.readers.delete("grace");
    const refreshed = await search(ada, { query: "weekly" });
    const card = refreshed.results[1].files[0].card;
    assert.equal(card?.state === "ok" && card.cannotOpen, 1);
    const requests: string[][] = [];
    drive.documents.attachmentMetadata = async (caller, ids) => {
      assert.equal(caller.user, "grace");
      requests.push([...ids]);
      return new Map(ids.map(id => [id, { id, state: "restricted" as const }]));
    };
    const restricted = await search(as("grace"), { query: "weekly" });
    assert.deepEqual(requests, [["plan"]]);
    assert.deepEqual(restricted.results.map(view => [view.id, view.files[0].state, view.files[0].name]), [[a.id, "restricted", undefined]]);
    assert.equal(restricted.results[0].files[0].card?.state, "restricted");
    assert.equal(reads.at(-1)!.mock.callCount(), 2, "batch metadata replaces individual capability reads");
  });

  it("drops a revoked room, a recalled hit and an expired hit while assembling the same search page", async () => {
    let clock = 10_000;
    const repository = memoryChat();
    const provider = builtinChatProvider({ repository, now: () => clock });
    const settings = chatSettingsOf({ async value() { return undefined; }, async secret() { return undefined; } });
    const chat = createChat({ repository, provider, settings, now: () => clock });
    const search = chatSearch(chat, repository, provider);
    const ada = as("ada");
    const first = await chat.create(ada, { kind: "space", name: "First", people: ["grace"] });
    const second = await chat.create(ada, { kind: "space", name: "Second", people: ["grace"] });
    await chat.send(ada, { conversation: first.id, text: "weekly revoked" });
    const recalled = await chat.send(ada, { conversation: second.id, text: "weekly recalled" });
    const expiring = await chat.send(ada, { conversation: second.id, text: "weekly expiring" });
    const kept = await chat.send(ada, { conversation: second.id, text: "weekly kept" });
    await repository.putMessage({ ...(await repository.message("acme", expiring.id))!, expiresAt: clock + 1 });
    const details = repository.threadDetails.bind(repository);
    repository.threadDetails = async (...args) => {
      const page = await details(...args);
      assert.equal(args[2].length, 4);
      await repository.putMember({ ...(await repository.member("acme", first.id, "grace"))!, state: "removed" });
      await repository.putMessage({ ...(await repository.message("acme", recalled.id))!, removedAt: clock });
      clock++;
      return page;
    };
    const page = await search(as("grace"), { query: "weekly" });
    assert.deepEqual(page.results.map(message => message.id), [kept.id]);
    assert.equal(page.cursor, undefined);
  });

  it("backfills unclassified rows in bounded resumable batches and falls back live before backfill", async t => {
    const clock = 50_000;
    const repository = memoryChat();
    const provider = builtinChatProvider({ repository, now: () => clock });
    const settings = chatSettingsOf({
      async value() { return undefined; },
      async secret() { return undefined; },
    });
    const catalog = new Map<string, { id: string; name: string; kind: string; mediaType?: string; size?: number }>([
      ["img-1", { id: "img-1", name: "cover.png", kind: "upload", mediaType: "image/png", size: 120 }],
      ["vid-1", { id: "vid-1", name: "demo.mp4", kind: "upload", mediaType: "video/mp4", size: 540 }],
      ["pdf-1", { id: "pdf-1", name: "handbook.pdf", kind: "upload", mediaType: "application/pdf", size: 300 }],
    ]);
    const allowedByUser = new Map<string, Set<string>>([
      ["ada", new Set(["img-1", "vid-1", "pdf-1"])],
      ["grace", new Set(["pdf-1"])], // Grace cannot read img-1 or vid-1
    ]);
    const documents = {
      allowed: async (caller: { user: string }, id: string) => Boolean(allowedByUser.get(caller.user)?.has(id)),
      capabilities: async (caller: { user: string }, id: string) => ({
        canRead: Boolean(allowedByUser.get(caller.user)?.has(id)),
        canShare: caller.user === "ada",
      }),
      entry: async (_ws: string, id: string) => catalog.get(id),
      find: async (caller: { user: string }, id: string) => allowedByUser.get(caller.user)?.has(id) ? catalog.get(id) : undefined,
    } as unknown as Documents;
    const chat = createChat({ repository, provider, settings, documents, now: () => clock });
    const search = chatSearch(chat, repository, provider);

    const ctx = (id: string): ExecutionContext => ({
      workspace: "acme",
      role: id === "ada" ? "owner" : "member",
      actor: { id, name: id, kind: "person" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: `req-${id}`,
    });

    const space = await chat.create(ctx("ada"), { kind: "space", name: "Media & Links", people: ["grace"] });
    const mText = await chat.send(ctx("ada"), { conversation: space.id, text: "launch alpha plain text note" });
    const mLink = await chat.send(ctx("ada"), { conversation: space.id, text: "launch alpha https://example.test/roadmap" });
    const mImg = await chat.send(ctx("ada"), { conversation: space.id, text: "launch alpha picture", files: ["img-1"] });
    const mVid = await chat.send(ctx("ada"), { conversation: space.id, text: "launch alpha recording", files: ["vid-1"] });
    const mPdf = await chat.send(ctx("ada"), { conversation: space.id, text: "launch alpha handbook", files: ["pdf-1"] });

    // Simulate legacy pre-CL3 rows by wiping classification flags & classifiedAt on all 5 messages.
    for (const msg of [mText, mLink, mImg, mVid, mPdf]) {
      const stored = (await repository.message("acme", msg.id))!;
      await repository.putMessage({
        ...stored,
        hasImage: false,
        hasVideo: false,
        hasLink: false,
        hasFile: false,
        classifiedAt: undefined,
      });
    }
    assert.equal((await repository.unclassifiedMessages("acme", 10)).length, 5);

    // Before backfill: combined keyword + type search still finds unclassified matches via live fallback,
    // while enforcing per-reader Drive access (Grace cannot match restricted img-1 / vid-1).
    const adaCombinedLink = await search(ctx("ada"), { query: "launch", type: "link" });
    assert.deepEqual(adaCombinedLink.results.map((r) => r.id), [mLink.id]);
    const assembly = t.mock.method(repository, "threadDetails");
    const adaCombinedImg = await search(ctx("ada"), { query: "launch", type: "image" });
    assert.deepEqual(assembly.mock.calls.flatMap(call => call.arguments[2].map(row => row.root)), [mPdf.id, mVid.id, mImg.id]);
    assert.deepEqual(adaCombinedImg.results.map((r) => r.id), [mImg.id]);
    const graceCombinedImg = await search(ctx("grace"), { query: "launch", type: "image" });
    assert.deepEqual(graceCombinedImg.results, [], "unauthorized reader must not see restricted image match");

    // Run bounded resumable backfill in batches of 2 (5 messages => 2 + 2 + 1 + 0).
    assert.deepEqual(await chat.backfillClassifications("acme", 2), { processed: 2, remaining: true });
    assert.equal((await repository.unclassifiedMessages("acme", 10)).length, 3);
    assert.deepEqual(await chat.backfillClassifications("acme", 2), { processed: 2, remaining: true });
    assert.equal((await repository.unclassifiedMessages("acme", 10)).length, 1);
    assert.deepEqual(await chat.backfillClassifications("acme", 2), { processed: 1, remaining: false });
    assert.equal((await repository.unclassifiedMessages("acme", 10)).length, 0);
    assert.deepEqual(await chat.backfillClassifications("acme", 2), { processed: 0, remaining: false });

    // After backfill: type-only search works across all 5 types and enforces per-reader Drive access!
    assert.deepEqual((await search(ctx("ada"), { type: "text" })).results.map((r) => r.id), [mLink.id, mText.id]);
    assert.deepEqual((await search(ctx("ada"), { type: "link" })).results.map((r) => r.id), [mLink.id]);
    assert.deepEqual((await search(ctx("ada"), { type: "image" })).results.map((r) => r.id), [mImg.id]);
    assert.deepEqual((await search(ctx("ada"), { type: "video" })).results.map((r) => r.id), [mVid.id]);
    assert.deepEqual((await search(ctx("ada"), { type: "file" })).results.map((r) => r.id), [mPdf.id]);

    assert.deepEqual((await search(ctx("grace"), { type: "image" })).results, []);
    assert.deepEqual((await search(ctx("grace"), { type: "video" })).results, []);
    assert.deepEqual((await search(ctx("grace"), { type: "file" })).results.map((r) => r.id), [mPdf.id]);
  });
});
