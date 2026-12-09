import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MESSAGE } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Documents } from "@open-workspace/server-core/documents";
import { chatPassages } from "./knowledge.ts";
import { canReadMessage, isDueForRemoval, isMessageExpired, readableFloor } from "./lifecycle.ts";
import { memoryChat } from "./memory.ts";
import { builtinChatProvider } from "./providers/builtin.ts";
import { createChat } from "./service.ts";
import { chatSettingsOf } from "./settings.ts";

describe("chat lifecycle evaluator (CL1; CHAT-150)", () => {
  it("readableFloor combines firstPosition and personal clearedBeforePosition", () => {
    assert.equal(readableFloor({ firstPosition: 0 }), 0);
    assert.equal(readableFloor({ firstPosition: 0, clearedBeforePosition: 0 }), 0);
    assert.equal(readableFloor({ firstPosition: 10, clearedBeforePosition: 0 }), 10);
    // Clearing up to position 5 hides position 5, so effective floor is 6.
    assert.equal(readableFloor({ firstPosition: 0, clearedBeforePosition: 5 }), 6);
    // When firstPosition already exceeds clearedBeforePosition + 1, firstPosition wins.
    assert.equal(readableFloor({ firstPosition: 10, clearedBeforePosition: 5 }), 10);
    assert.equal(readableFloor({ firstPosition: 10, clearedBeforePosition: 9 }), 10);
    assert.equal(readableFloor({ firstPosition: 10, clearedBeforePosition: 10 }), 11);
    assert.equal(readableFloor({ firstPosition: 10, clearedBeforePosition: 20 }), 21);
  });

  it("isMessageExpired evaluates exact boundary at expiresAt", () => {
    assert.equal(isMessageExpired({}, 1_000), false);
    assert.equal(isMessageExpired({ expiresAt: undefined }, 1_000), false);
    assert.equal(isMessageExpired({ expiresAt: 1_001 }, 1_000), false);
    assert.equal(isMessageExpired({ expiresAt: 1_000 }, 1_000), true);
    assert.equal(isMessageExpired({ expiresAt: 999 }, 1_000), true);
  });

  it("canReadMessage enforces membership state, readableFloor, removal and expiry together", () => {
    const active = { state: "active" as const, firstPosition: 5, clearedBeforePosition: 10 };
    // Readable message at or above floor (11), not removed, not expired.
    assert.equal(canReadMessage(active, { position: 11 }, 1_000), true);
    assert.equal(canReadMessage(active, { position: 11, expiresAt: 2_000 }, 1_000), true);
    // At or below clearedBeforePosition (10) is hidden.
    assert.equal(canReadMessage(active, { position: 10 }, 1_000), false);
    assert.equal(canReadMessage(active, { position: 5 }, 1_000), false);
    // Non-active member cannot read.
    assert.equal(canReadMessage({ ...active, state: "left" }, { position: 11 }, 1_000), false);
    assert.equal(canReadMessage({ ...active, state: "removed" }, { position: 11 }, 1_000), false);
    // Removed message cannot be read.
    assert.equal(canReadMessage(active, { position: 11, removedAt: 500 }, 1_000), false);
    // Expired message cannot be read even before worker removal.
    assert.equal(canReadMessage(active, { position: 11, expiresAt: 1_000 }, 1_000), false);
    assert.equal(canReadMessage(active, { position: 11, expiresAt: 999 }, 1_000), false);
    // Ordinary member with clearedBeforePosition 0 uses firstPosition directly.
    assert.equal(canReadMessage({ state: "active", firstPosition: 5, clearedBeforePosition: 0 }, { position: 5 }, 1_000), true);
    assert.equal(canReadMessage({ state: "active", firstPosition: 5, clearedBeforePosition: 0 }, { position: 4 }, 1_000), false);
  });

  it("isDueForRemoval matches only non-removed messages whose expiresAt <= now", () => {
    assert.equal(isDueForRemoval({}, 1_000), false);
    assert.equal(isDueForRemoval({ expiresAt: 1_001 }, 1_000), false);
    assert.equal(isDueForRemoval({ expiresAt: 1_000 }, 1_000), true);
    assert.equal(isDueForRemoval({ expiresAt: 500 }, 1_000), true);
    assert.equal(isDueForRemoval({ expiresAt: 500, removedAt: 600 }, 1_000), false);
  });

  it("enforces readableFloor and expiresAt across all service read paths and Knowledge readableRevisions", async () => {
    let clock = 10_000;
    const repository = memoryChat();
    const provider = builtinChatProvider({ repository, now: () => clock });
    const settings = chatSettingsOf({
      async value() { return undefined; },
      async secret() { return undefined; },
    });
    const documents = {
      allowed: async () => true,
      capabilities: async () => ({ canRead: true, canShare: true }),
      entry: async (_ws: string, id: string) => ({ id, name: `${id}.txt`, kind: "file", mediaType: "text/plain", size: 12 }),
      find: async (_caller: unknown, id: string) => ({ id }),
    } as unknown as Documents;
    const chat = createChat({ repository, provider, settings, documents, now: () => clock });
    const passages = chatPassages(chat, repository, provider, undefined, async () => true, () => clock);

    const ctx = (id: string): ExecutionContext => ({
      workspace: "acme",
      role: id === "ada" ? "owner" : "member",
      actor: { id, name: id, kind: "person" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: `req-${id}`,
    });

    const room = await chat.create(ctx("ada"), { kind: "space", name: "Lifecycle", people: ["grace"] });
    const m1 = await chat.send(ctx("ada"), { conversation: room.id, text: "Early with file", files: ["file-1"] });
    const m2 = await chat.send(ctx("ada"), { conversation: room.id, text: "Expiring with file", files: ["file-2"] });
    const m3 = await chat.send(ctx("ada"), { conversation: room.id, text: "Quoting expiring", quote: m2.id });
    const r1 = await chat.send(ctx("ada"), { conversation: room.id, text: "Thread reply expiring", thread: m3.id });
    const r2 = await chat.send(ctx("ada"), { conversation: room.id, text: "Thread reply lasting", thread: m3.id });

    // Attach expiry deadlines to m2 and r1 without touching ordinary messages m1, m3, r2.
    const storedM2 = (await repository.message("acme", m2.id))!;
    const storedR1 = (await repository.message("acme", r1.id))!;
    await repository.putMessage({ ...storedM2, expiresAt: 20_000 });
    await repository.putMessage({ ...storedR1, expiresAt: 20_000 });

    // Grace clears her own history up through m1 (Ada is unaffected).
    await repository.clearHistory("acme", room.id, "grace", m1.position, clock);

    // Before expiry (clock = 15_000): Grace sees m2, m3 (with available quote), file-2 only, both thread replies.
    clock = 15_000;
    await assert.rejects(chat.message(ctx("grace"), { conversation: room.id, message: m1.id }), (e: unknown) => e instanceof WorkspaceError && e.code === "not_found");
    assert.equal((await chat.message(ctx("ada"), { conversation: room.id, message: m1.id })).id, m1.id);
    assert.equal((await chat.locate(ctx("grace"), { conversation: room.id, message: m1.id })).message, "missing");
    assert.equal((await chat.locate(ctx("grace"), { conversation: room.id, message: m2.id })).message, "ok");
    const listBefore = await chat.messages(ctx("grace"), { conversation: room.id });
    assert.deepEqual(listBefore.messages.map((m) => m.id), [m2.id, m3.id]);
    assert.equal(listBefore.messages[1].quote?.state, "available");
    assert.deepEqual((await chat.files(ctx("grace"), { conversation: room.id })).map((f) => f.file.id), ["file-2"]);
    assert.equal((await chat.messages(ctx("grace"), { conversation: room.id, thread: m3.id })).messages.length, 2);

    // Knowledge readableRevisions hides m1 for Grace (cleared), exposes m2 & m3; Ada still reads m1.
    const refs = [m1.id, m2.id, m3.id].map((id) => ({ workspace: "acme", type: MESSAGE, id }));
    const graceRevBefore = await passages.readableRevisions(ctx("grace"), refs, "candidate");
    assert.equal(graceRevBefore[0], undefined);
    assert.ok(graceRevBefore[1]);
    assert.ok(graceRevBefore[2]);
    const adaRevBefore = await passages.readableRevisions(ctx("ada"), refs, "candidate");
    assert.ok(adaRevBefore[0] && adaRevBefore[1] && adaRevBefore[2]);

    // After expiry (clock = 20_000) with NO worker cleanup yet:
    // m2 and r1 become unreadable across get, list, locate, quotes, files, threads, unread and Knowledge!
    clock = 20_000;
    await assert.rejects(chat.message(ctx("grace"), { conversation: room.id, message: m2.id }), (e: unknown) => e instanceof WorkspaceError && e.code === "not_found");
    await assert.rejects(chat.message(ctx("ada"), { conversation: room.id, message: m2.id }), (e: unknown) => e instanceof WorkspaceError && e.code === "not_found");
    assert.equal((await chat.locate(ctx("grace"), { conversation: room.id, message: m2.id })).message, "missing");
    const listAfter = await chat.messages(ctx("grace"), { conversation: room.id });
    assert.deepEqual(listAfter.messages.map((m) => m.id), [m3.id]);
    assert.deepEqual(listAfter.messages[0].quote, { state: "unavailable" });
    assert.equal(listAfter.messages[0].replies?.replies, 1);
    assert.deepEqual(await chat.files(ctx("grace"), { conversation: room.id }), []);
    assert.deepEqual((await chat.messages(ctx("grace"), { conversation: room.id, thread: m3.id })).messages.map((m) => m.id), [r2.id]);
    const threadsAfter = await chat.threads(ctx("grace"), { conversation: room.id, filter: "all" });
    assert.equal(threadsAfter.length, 1);
    assert.equal(threadsAfter[0].replies?.replies, 1);

    // Conversation preview & unread counts exclude expired and cleared messages.
    const [viewBeforeClearAll] = await chat.conversations(ctx("grace"));
    assert.equal(viewBeforeClearAll.last?.id, m3.id);
    assert.equal(viewBeforeClearAll.unread, 1);
    // Clear past m3 too -> preview disappears and unread drops to 0.
    await repository.clearHistory("acme", room.id, "grace", r2.position, clock);
    const [viewAfterClearAll] = await chat.conversations(ctx("grace"));
    assert.equal(viewAfterClearAll.last, undefined);
    assert.equal(viewAfterClearAll.unread, 0);
    assert.equal((await chat.unread(ctx("grace"))).conversations, 0);

    // Knowledge readableRevisions immediately hides expired m2 even for Ada.
    const adaRevAfter = await passages.readableRevisions(ctx("ada"), refs, "candidate");
    assert.ok(adaRevAfter[0]);
    assert.equal(adaRevAfter[1], undefined);
    assert.ok(adaRevAfter[2]);
  });
});
