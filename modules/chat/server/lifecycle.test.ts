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
import { permissionsOf } from "./rules.ts";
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

  it("enforces chat.historyToggleAllowedBy and lock rules in permissionsOf.toggleHistory (CL4; CHAT-157)", () => {
    const baseGuests = { allowed: true, whoMayAdd: "members" as const, directMessages: true, createSpaces: false };
    const basePolicy = {
      externalMessaging: "anyone" as const,
      externalSpaces: "anyone" as const,
      fileSharing: "all" as const,
      externalFileSharing: true,
      thirdPartyApps: "allowed" as const,
      historyDefaultLocked: false,
      hasExternal: false,
    };
    const makeConv = (kind: "direct" | "group" | "space" | "self" | "ephemeral") => ({
      workspace: "acme", id: `c-${kind}`, kind, name: kind, allowsGuests: false, discoverable: false,
      settings: { membersMayAdd: true, everyone: "members" as const }, createdBy: "ada", createdAt: 1, changedAt: 1,
      lastPosition: 0, lastActivityAt: 1, version: 1,
    });
    const makeMember = (role: "member" | "manager") => ({
      workspace: "acme", conversation: "c", user: "u", role, state: "active" as const, firstPosition: 0,
      history: { mode: "all" as const }, addedAt: 1, notify: "default" as const, muted: false, starred: false, changedAt: 1,
    });

    // self & ephemeral are always refused.
    assert.deepEqual(permissionsOf(makeConv("self"), makeMember("member"), "owner", baseGuests, false, true, false, basePolicy).toggleHistory.allowed, false);
    const eph = permissionsOf(makeConv("ephemeral"), makeMember("member"), "owner", baseGuests, false, true, false, basePolicy).toggleHistory;
    assert.equal(eph.allowed, false);
    if (!eph.allowed) assert.equal(eph.why, "ephemeral");

    // guest is always refused.
    const guestDm = permissionsOf(makeConv("direct"), makeMember("member"), "guest", baseGuests, false, true, false, basePolicy).toggleHistory;
    assert.equal(guestDm.allowed, false);
    if (!guestDm.allowed) assert.equal(guestDm.why, "guest");

    // locked refuses everyone including org admins.
    const locked = permissionsOf(makeConv("direct"), makeMember("manager"), "owner", baseGuests, false, true, false, { ...basePolicy, historyDefaultLocked: true, isAdmin: true }).toggleHistory;
    assert.equal(locked.allowed, false);
    if (!locked.allowed) assert.equal(locked.why, "historyLocked");

    // participants (default): DM participants allowed, space member refused, space manager & org admin allowed.
    assert.equal(permissionsOf(makeConv("direct"), makeMember("member"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "participants" }).toggleHistory.allowed, true);
    assert.equal(permissionsOf(makeConv("space"), makeMember("member"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "participants" }).toggleHistory.allowed, false);
    assert.equal(permissionsOf(makeConv("space"), makeMember("manager"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "participants" }).toggleHistory.allowed, true);
    assert.equal(permissionsOf(makeConv("space"), makeMember("member"), "admin", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "participants", isAdmin: true }).toggleHistory.allowed, true);

    // managers: DM member refused (why: managers), space manager allowed, org admin allowed.
    const dmManagers = permissionsOf(makeConv("direct"), makeMember("member"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "managers" }).toggleHistory;
    assert.equal(dmManagers.allowed, false);
    if (!dmManagers.allowed) assert.equal(dmManagers.why, "managers");
    assert.equal(permissionsOf(makeConv("space"), makeMember("manager"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "managers" }).toggleHistory.allowed, true);
    assert.equal(permissionsOf(makeConv("direct"), makeMember("member"), "admin", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "managers", isAdmin: true }).toggleHistory.allowed, true);

    // admins: space manager refused (why: adminsOnly), DM member refused (why: adminsOnly), org admin allowed.
    const spaceAdmins = permissionsOf(makeConv("space"), makeMember("manager"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "admins", isAdmin: false }).toggleHistory;
    assert.equal(spaceAdmins.allowed, false);
    if (!spaceAdmins.allowed) assert.equal(spaceAdmins.why, "adminsOnly");
    const dmAdmins = permissionsOf(makeConv("direct"), makeMember("member"), "member", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "admins", isAdmin: false }).toggleHistory;
    assert.equal(dmAdmins.allowed, false);
    if (!dmAdmins.allowed) assert.equal(dmAdmins.why, "adminsOnly");
    assert.equal(permissionsOf(makeConv("space"), makeMember("member"), "admin", baseGuests, false, true, false, { ...basePolicy, historyToggleAllowedBy: "admins", isAdmin: true }).toggleHistory.allowed, true);
  });

  it("expireDue respects RETENTION_PORT holds/keep rules and is idempotent across retries (CL4; CHAT-157, CHAT-162)", async () => {
    let clock = 1_000_000;
    const repository = memoryChat();
    const provider = builtinChatProvider({ repository, now: () => clock });
    const settingValues = new Map<string, unknown>([["chat.historyOffExpiryHours", 24]]);
    const settings = chatSettingsOf({
      async value<T>(key: string) { return settingValues.get(key) as T | undefined; },
      async secret() { return undefined; },
    });
    const published: { type: string; data: unknown }[] = [];
    const recordedDeletions: { resourceId: string; count: number }[] = [];
    let holdIds = new Set<string>();
    const chat = createChat({
      repository,
      provider,
      settings,
      events: {
        publish: async (_ctx: ExecutionContext, type: string, data: unknown) => { published.push({ type, data }); },
      } as never,
      retention: {
        canDeleteByPolicy: async (_ctx: ExecutionContext, input: { resourceId: string }) => {
          if (holdIds.has(input.resourceId)) {
            return { allowed: false, blockedBy: "hold", holdId: "hold-1", reason: "Active legal hold" };
          }
          return { allowed: true, blockedBy: null, reason: "Allowed" };
        },
        recordPolicyDeletion: async (_ctx: ExecutionContext, input: { resourceId: string; count: number }) => {
          recordedDeletions.push({ resourceId: input.resourceId, count: input.count });
        },
        listRules: async () => [],
      } as never,
      now: () => clock,
    });
    const ctx = (id: string): ExecutionContext => ({
      workspace: "acme",
      role: id === "ada" ? "owner" : "member",
      actor: { id, name: id, kind: "person" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: `req-${id}`,
    });

    const dm = await chat.create(ctx("ada"), { kind: "direct", people: ["grace"] });
    const keptOn = await chat.send(ctx("ada"), { conversation: dm.id, text: "Sent while history on" });
    assert.equal(keptOn.expiresAt, undefined);

    await chat.setHistory(ctx("ada"), { conversation: dm.id, historyEnabled: false });
    const offHeld = await chat.send(ctx("ada"), { conversation: dm.id, text: "Off-history under hold" });
    const offNormal = await chat.send(ctx("ada"), { conversation: dm.id, text: "Off-history normal", id: "client-id-off-1" });
    assert.equal(offHeld.expiresAt, offHeld.sentAt + 24 * 3_600_000);
    assert.equal(offNormal.expiresAt, offNormal.sentAt + 24 * 3_600_000);

    // Edit offNormal before expiry: deadline stays fixed at sentAt + 24h.
    clock += 60_000;
    const edited = await chat.edit(ctx("ada"), { conversation: dm.id, message: offNormal.id, text: "Off-history edited" });
    assert.equal(edited.expiresAt, offNormal.expiresAt);

    // Toggle history back on: offHeld and offNormal keep their deadlines; new message has none.
    await chat.setHistory(ctx("ada"), { conversation: dm.id, historyEnabled: true });
    const afterOn = await chat.send(ctx("ada"), { conversation: dm.id, text: "Sent after back on" });
    assert.equal(afterOn.expiresAt, undefined);

    holdIds = new Set([offHeld.id]);

    // Advance right to the exact expiry boundary.
    clock = offNormal.expiresAt!;

    // Dry run reports 1 removed, 1 preserved by hold without mutating state.
    const dry = await chat.expireDue("acme", 100, { dryRun: true });
    assert.equal(dry.checked, 2);
    assert.equal(dry.removed, 1);
    assert.equal(dry.preservedByHold, 1);
    assert.equal((await repository.message("acme", offNormal.id))?.removedAt, undefined);

    // Live sweep removes offNormal and preserves offHeld.
    const live = await chat.expireDue("acme", 100);
    assert.equal(live.checked, 2);
    assert.equal(live.removed, 1);
    assert.equal(live.preservedByHold, 1);

    const storedNormal = (await repository.message("acme", offNormal.id))!;
    assert.equal(storedNormal.removedBy, "expiry");
    assert.equal(storedNormal.removedKind, "remove");
    assert.ok(storedNormal.removedAt !== undefined);
    // Provider body and edit event were redacted.
    const conv = (await repository.conversation("acme", dm.id))!;
    assert.equal((await provider.read("acme", conv.room!, [storedNormal.eventId, storedNormal.editEvent!])).size, 0);
    // Removed event published once with by: "expiry" and policy deletion recorded once.
    const removedEvents = published.filter((e) => e.type === "chat.message.removed");
    assert.equal(removedEvents.length, 1);
    assert.deepEqual(removedEvents[0].data, { conversation: dm.id, message: offNormal.id, thread: null, by: "expiry", kind: "remove" });
    assert.deepEqual(recordedDeletions, [{ resourceId: offNormal.id, count: 1 }]);

    // Held message is NOT redacted in provider / DB, yet ordinary readers still cannot read it.
    const storedHeld = (await repository.message("acme", offHeld.id))!;
    assert.equal(storedHeld.removedAt, undefined);
    assert.equal((await provider.read("acme", conv.room!, [storedHeld.eventId])).size, 1);
    await assert.rejects(chat.message(ctx("grace"), { conversation: dm.id, message: offHeld.id }), (e: unknown) => e instanceof WorkspaceError && e.code === "not_found");

    // Re-running expireDue is idempotent: offNormal is not re-removed or re-emitted.
    const second = await chat.expireDue("acme", 100);
    assert.equal(second.removed, 0);
    assert.equal(second.preservedByHold, 1);
    assert.equal(published.filter((e) => e.type === "chat.message.removed").length, 1);

    // Retrying send with the same client id never resurrects the expired message.
    await assert.rejects(chat.send(ctx("ada"), { conversation: dm.id, text: "Resurrect?", id: "client-id-off-1" }), (e: unknown) => e instanceof WorkspaceError && e.code === "not_found");

    // Release legal hold -> next sweep removes offHeld cleanly.
    holdIds.clear();
    const afterRelease = await chat.expireDue("acme", 100);
    assert.equal(afterRelease.removed, 1);
    assert.equal(afterRelease.preservedByHold, 0);
    assert.equal((await repository.message("acme", offHeld.id))?.removedBy, "expiry");

    // History-on messages (keptOn, afterOn) are untouched and still readable.
    const remaining = await chat.messages(ctx("grace"), { conversation: dm.id });
    assert.deepEqual(remaining.messages.filter((m) => !m.notice).map((m) => m.id), [keptOn.id, afterOn.id]);
  });
});
