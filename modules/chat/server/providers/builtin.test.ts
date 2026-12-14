import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { startConsumer } from "../consumer.ts";
import { memoryChat } from "../memory.ts";
import { readProviderRooms, type ChatProvider, type ProviderMessage } from "../provider.ts";
import type { ActiveChatBackend } from "../settings.ts";
import { builtinChatProvider, isBuiltinMedia, isBuiltinRoom, isBuiltinSyncToken } from "./builtin.ts";
import { routingChatProvider } from "./routing.ts";

const draft = (id: string, text: string, extra: Partial<ProviderMessage> = {}): ProviderMessage => ({
  id, text, mentions: [], everyone: false, files: [], ...extra,
});

test("RT1: a local echo waits for the sender and a stale checkpoint cannot move backwards", async t => {
  const repository = memoryChat();
  const provider = builtinChatProvider({ repository, blobs: memoryBlobStores().area("chat-voice") });
  const room = await provider.createRoom("acme", { id: "c1", kind: "space", name: "General" }, []);
  const initial = await provider.sync("acme", undefined, 0);
  await repository.putStream("acme", initial.next, 1);
  const post = await provider.send("acme", room, "ada", draft("one", "A message"), "tx-one");
  t.mock.method(repository, "workspaces", async () => ["acme"]);
  const reads = t.mock.method(repository, "messagesById");
  const errors: unknown[] = [];
  const polls = t.mock.method(provider, "sync");
  const consumer = startConsumer({
    repository, provider, roles: async () => new Map(), log: error => errors.push(error), run: true,
  });
  try {
    await t.waitFor(() => assert.equal(polls.mock.callCount(), 1));
    assert.equal(reads.mock.callCount(), 0);
    await repository.putMessage({
      workspace: "acme", conversation: "c1", id: "one", eventId: post.eventId, thread: "", sender: "ada",
      sentAt: post.at, position: 1, mentions: [], everyone: false, files: [],
    });
    await repository.putStream("acme", "builtin:2", 2);
    await t.waitFor(() => assert.equal(polls.mock.callCount(), 2));
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(await repository.stream("acme"), "builtin:2");
    assert.deepEqual(errors, []);
  } finally {
    await consumer.stop();
  }
});

test("builtinChatProvider handles rooms, idempotent send/edit/settleEdit/react/transcript, media, search, redaction and sync", async () => {
  const repository = memoryChat();
  const blobs = memoryBlobStores().area("chat-voice");
  let clock = 1_700_000_000_000;
  const provider = builtinChatProvider({ repository, blobs, now: () => ++clock });

  const state = await provider.state("acme");
  assert.equal(state.configured, true);
  assert.equal(state.ready, true);
  assert.match(state.server ?? "", /built-in/i);

  const room = await provider.createRoom("acme", { id: "c1", kind: "space", name: "General" }, [
    { user: "ada", name: "Ada", role: "manager" },
    { user: "bob", name: "Bob", role: "member" },
  ]);
  assert.equal(isBuiltinRoom(room), true);

  // Initial sync returns current cursor with zero events.
  const initial = await provider.sync("acme", undefined, 0);
  assert.deepEqual(initial.events, []);
  assert.equal(isBuiltinSyncToken(initial.next), true);

  // Idempotent send: retrying same transaction returns the original event without overwriting text.
  const first = await provider.send("acme", room, "ada", draft("m1", "Launch checklist alpha"), "tx-m1");
  const retry = await provider.send("acme", room, "ada", draft("m1", "Different text"), "tx-m1");
  assert.equal(retry.eventId, first.eventId);
  assert.equal(retry.message.text, "Launch checklist alpha");
  const previews = (expectedRoom: string) => provider.readPreviews!("acme", new Map([[first.eventId, expectedRoom]]));
  assert.equal((await previews(room))?.get(first.eventId)?.room, room);
  assert.equal((await previews("wrong-room"))?.size, 0);

  // App message keeps app.connector as sender and supports edit + settleEdit idempotency.
  const appMsg = await provider.send("acme", room, "ada", draft("m-app", "Task started", {
    app: { connector: "bot-1", name: "Bot", requester: "ada", task: "t1", state: "running", sequence: 1 },
  }), "app-post-1");
  assert.equal(appMsg.sender, "bot-1");
  const appEdit = await provider.edit("acme", room, "ada", appMsg.eventId, draft("m-app", "Task done", {
    app: { connector: "bot-1", name: "Bot", requester: "ada", task: "t1", state: "completed", sequence: 2 },
  }), "app-edit-1");
  assert.equal(await provider.settleEdit("acme", room, "ada", appMsg.eventId, "app-edit-1"), appEdit.eventId);

  // Pending edit settled by retention BEFORE delayed edit arrives blocks late content.
  const settledId = await provider.settleEdit("acme", room, "ada", first.eventId, "edit-delayed");
  const lateEdit = await provider.edit("acme", room, "ada", first.eventId, draft("m1", "Should not land"), "edit-delayed");
  assert.equal(lateEdit.eventId, settledId);
  const settledRead = (await provider.read("acme", room, [settledId])).get(settledId);
  assert.equal(settledRead?.type === "edit" ? settledRead.message.text : "wrong", "");

  // Normal edits + edits() listing.
  const edit1 = await provider.edit("acme", room, "ada", first.eventId, draft("m1", "Launch checklist beta"), "edit-1");
  const edit2 = await provider.edit("acme", room, "ada", first.eventId, draft("m1", "Launch checklist gamma"), "edit-2");
  const allEdits = await provider.edits("acme", room, first.eventId);
  assert.deepEqual(allEdits, [settledId, edit1.eventId, edit2.eventId]);

  // Reaction + idempotency.
  const react1 = await provider.react("acme", room, "bob", first.eventId, "👍", "rx-1");
  const reactRetry = await provider.react("acme", room, "bob", first.eventId, "👍", "rx-1");
  assert.equal(reactRetry.eventId, react1.eventId);

  // Voice recording in shared BLOB_STORAGE + transcript searchable while voice root is not.
  const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
  const uri = await provider.putMedia("acme", "ada", { bytes: audioBytes, mediaType: "audio/wav", name: "note.wav" });
  assert.equal(isBuiltinMedia(uri), true);
  const loaded = await provider.media("acme", uri);
  assert.deepEqual(loaded?.bytes, audioBytes);
  assert.equal(loaded?.mediaType, "audio/wav");
  // Cross-workspace isolation on media!
  assert.equal(await provider.media("other-org", uri), undefined);

  const voiceMsg = await provider.send("acme", room, "ada", draft("m-voice", "ignored-placeholder", {
    voice: { media: uri, mediaType: "audio/wav", size: audioBytes.byteLength, seconds: 2.5, waveform: [10, 20], transcript: "pending" },
  }), "tx-voice");
  assert.equal((await provider.search("acme", [room], "ignored-placeholder")).hits.length, 0);
  const tr = await provider.transcript("acme", room, voiceMsg.eventId, { id: "m-voice", text: "Quarterly forecast approved", language: "en" }, "tr-1");
  const trSearch = await provider.search("acme", [room], "forecast approved");
  assert.deepEqual(trSearch.hits, [{ room, eventId: tr.eventId }]);

  // Case-insensitive search returns newest first and excludes redacted events.
  const hitsBefore = await provider.search("acme", [room], "CHECKLIST");
  assert.deepEqual(hitsBefore.hits.map((h) => h.eventId), [edit2.eventId, edit1.eventId, first.eventId]);

  // Redaction scrubs payload and search index, omits from read(), and emits redaction in sync().
  await provider.redact("acme", room, edit1.eventId, "cleanup");
  assert.equal((await provider.readPreviews!("acme", new Map([[edit1.eventId, room]])))?.size, 0);
  const afterRead = await provider.read("acme", room, [first.eventId, edit1.eventId, edit2.eventId]);
  assert.equal(afterRead.has(first.eventId), true);
  assert.equal(afterRead.has(edit1.eventId), false);
  assert.equal(afterRead.has(edit2.eventId), true);
  assert.deepEqual((await provider.search("acme", [room], "beta")).hits, []);

  // Sync replays events in order since initial token.
  const synced = await provider.sync("acme", initial.next, 0);
  assert.equal(synced.localEcho, true);
  assert.ok(synced.events.some((ev) => ev.type === "message" && ev.eventId === first.eventId));
  assert.ok(synced.events.some((ev) => ev.type === "transcript" && ev.eventId === tr.eventId));
  assert.ok(synced.events.some((ev) => ev.type === "reaction" && ev.eventId === react1.eventId));
  assert.ok(synced.events.some((ev) => ev.type === "redaction" && ev.target === edit1.eventId));

  // Subsequent sync with AbortSignal aborts cleanly without hanging.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(provider.sync("acme", synced.next, 5_000, ac.signal), (err: unknown) => (err as Error)?.name === "AbortError");
  await provider.close();
});

test("built-in batch reads isolate room and event pairs and omit redacted messages in one lookup", async (t) => {
  const repository = memoryChat();
  const provider = builtinChatProvider({ repository });
  t.after(() => provider.close());
  const room = (id: string) => provider.createRoom("acme", { id, kind: "space", name: id }, []);
  const a = await room("a"), b = await room("b");
  const send = (target: string, id: string) => provider.send("acme", target, "ada", draft(id, id), id);
  const first = await send(a, "first"), second = await send(b, "second");
  const other = await send(b, "wrong room"), recalled = await send(a, "recalled");
  await provider.redact("acme", a, recalled.eventId);
  const lookup = t.mock.method(repository, "providerEventsByIds");
  const rooms = new Map([
    [a, [first.eventId, first.eventId, recalled.eventId, other.eventId]],
    [b, [second.eventId]],
  ]);
  assert.ok(provider.readMany);
  const read = await provider.readMany("acme", rooms);
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(read.get(a), new Map([[first.eventId, first]]));
  assert.deepEqual(read.get(b), new Map([[second.eventId, second]]));
  const outside = await provider.readMany("other", rooms);
  assert.equal(outside.get(a)?.size, 0);
  assert.equal(outside.get(b)?.size, 0);
  const unavailable = { ...provider, async readMany() { throw new Error("Batch unavailable"); } };
  assert.deepEqual(await readProviderRooms(unavailable, "acme", rooms), read);
});

test("routingChatProvider routes per workspace between builtin, optional Matrix override, and none (AT-20)", async () => {
  const repository = memoryChat();
  const builtin = builtinChatProvider({ repository });
  const matrixCalls: string[] = [];
  const stubMatrix = {
    async state() { matrixCalls.push("state"); return { configured: true, ready: true, server: "Tuwunel", version: "2.0.0" }; },
    async createRoom() { matrixCalls.push("createRoom"); return "!matrix:chat.test"; },
    async setMembers() {},
    async setRoom() {},
    async send(_w, room, sender, message) { matrixCalls.push(`send:${room}`); return { room, eventId: "$mx1", at: 1, sender, type: "message" as const, message }; },
    async edit() { return { eventId: "$mx2", at: 2 }; },
    async react() { return { eventId: "$mx3", at: 3 }; },
    async settleEdit() { return "$mx4"; },
    async edits() { return []; },
    async putMedia() { matrixCalls.push("putMedia"); return "mxc://chat.test/abc"; },
    async media(_w, uri) { matrixCalls.push(`media:${uri}`); return { bytes: new Uint8Array([9]), mediaType: "audio/ogg" }; },
    async transcript() { return { eventId: "$mx5", at: 5 }; },
    async redact() {},
    async read(_workspace, room) {
      if (room === "!offline:chat.test") throw new Error("Unavailable room");
      return new Map([["$mx1", { room, eventId: "$mx1", at: 1, type: "message" as const, message: draft("m2", "Hello Matrix") }]]);
    },
    async search() { matrixCalls.push("search"); return { hits: [] }; },
    async revoke() { matrixCalls.push("revoke"); },
    async sync(_w, since) { matrixCalls.push(`sync:${since ?? "fresh"}`); return { events: [], next: "s1" }; },
    async close() {},
  } satisfies ChatProvider;

  const modes = new Map<string, ActiveChatBackend>([["org-default", "builtin"], ["org-matrix", "matrix"], ["org-off", "none"]]);
  const router = routingChatProvider({ backend: async (ws) => modes.get(ws) ?? "builtin", builtin, matrix: stubMatrix });

  assert.equal((await router.state("org-default")).server, "Open Workspace built-in");
  const builtinRoom = await router.createRoom("org-default", { id: "c1", kind: "direct", name: "" }, []);
  assert.equal(isBuiltinRoom(builtinRoom), true);
  const sentBuiltin = await router.send("org-default", builtinRoom, "ada", draft("m1", "Hello builtin"), "tx1");

  // Switching org-default to Matrix routes new rooms to Matrix while still reading existing builtin rooms seamlessly.
  modes.set("org-default", "matrix");
  assert.equal((await router.state("org-default")).server, "Tuwunel");
  const matrixRoom = await router.createRoom("org-default", { id: "c2", kind: "space", name: "Ops" }, []);
  assert.equal(matrixRoom, "!matrix:chat.test");
  const oldMsg = await router.read("org-default", builtinRoom, [sentBuiltin.eventId]);
  assert.equal(oldMsg.size, 1);
  assert.ok(router.readMany);
  const rooms = new Map([[builtinRoom, [sentBuiltin.eventId]], ["!offline:chat.test", ["$mx1"]], [matrixRoom, ["$mx1"]]]);
  const messages = await router.readMany("org-default", rooms);
  assert.deepEqual(messages.get(builtinRoom), oldMsg);
  assert.equal(messages.get("!offline:chat.test")?.size, 0);
  assert.equal(messages.get(matrixRoom)?.get("$mx1")?.room, matrixRoom);
  await assert.rejects(router.readMany("org-off", rooms), (err: unknown) => err instanceof WorkspaceError && err.code === "not_configured");
  // Sync strips incompatible builtin cursor when handing over to Matrix.
  await router.sync("org-default", "builtin:10", 0);
  assert.ok(matrixCalls.includes("sync:fresh"));

  // Disabled organization ("none") reports unconfigured and refuses writes with not_configured (AT-20).
  const offState = await router.state("org-off");
  assert.deepEqual([offState.configured, offState.ready], [false, false]);
  await assert.rejects(
    router.createRoom("org-off", { id: "c3", kind: "direct", name: "" }, []),
    (err: unknown) => err instanceof WorkspaceError && err.code === "not_configured",
  );
  await router.close();
});
