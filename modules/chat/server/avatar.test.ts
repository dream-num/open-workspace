import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import {
  CHAT_CONVERSATION_AVATAR_KEY,
  CHAT_CONVERSATION_AVATARS,
  collageMaxForSize,
  collageRowPattern,
  type ChatMessage,
  type CommonConversations,
  type ConversationView,
} from "@open-workspace/chat-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { RecipientSearchResult } from "@open-workspace/core/recipient";
import { createConversationAvatarStore, sanitizeConversationAvatar } from "./avatar.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

/*
 * Unit and capability tests for group conversation & space avatars:
 * - Balanced 1..9 collage layout & responsive size cap (24px -> max 4, >=32px -> max 9)
 * - Stable join-order `avatarPeople` identical across readers
 * - Ownership succession and organization administrator override
 * - Raster cover validation (PNG/JPEG/WebP only, metadata stripped, SVG/GIF/oversized rejected)
 * - HTTP/MCP capability parity (`chat.conversation.avatar.set` / `.clear`), timeline notices, event emission,
 *   promotion preservation (`group` -> `space`), discoverable browse covers, and auth read checks.
 */

function makePng(width: number, height: number, [r, g, b]: [number, number, number] = [26, 115, 232], textChunk?: string): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([r, g, b]))]);
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(textChunk ? [chunk("tEXt", Buffer.from(`Comment\0${textChunk}`, "latin1"))] : []),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ];
  return Buffer.concat(parts);
}

const refusal = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { if (error instanceof WorkspaceError) return error.code; throw error; }
  assert.fail("expected refusal");
};

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

test("collageRowPattern and collageMaxForSize follow Option A layout rules", () => {
  assert.deepEqual(collageRowPattern(1), [1]);
  assert.deepEqual(collageRowPattern(2), [2]);
  assert.deepEqual(collageRowPattern(3), [1, 2]);
  assert.deepEqual(collageRowPattern(4), [2, 2]);
  assert.deepEqual(collageRowPattern(5), [2, 3]);
  assert.deepEqual(collageRowPattern(6), [3, 3]);
  assert.deepEqual(collageRowPattern(7), [1, 3, 3]);
  assert.deepEqual(collageRowPattern(8), [2, 3, 3]);
  assert.deepEqual(collageRowPattern(9), [3, 3, 3]);
  assert.deepEqual(collageRowPattern(12), [3, 3, 3]);

  assert.equal(collageMaxForSize(24), 4);
  assert.equal(collageMaxForSize(31), 4);
  assert.equal(collageMaxForSize(32), 9);
  assert.equal(collageMaxForSize(40), 9);
  assert.equal(collageMaxForSize(56), 9);
});

for (const automatic of [true, false]) {
  test(`guest-created group records the first internal owner (automatic acceptance: ${automatic})`, async () => {
    const { call } = chatFor(homeserver.url, { "chat.autoAcceptInvitations": automatic });
    const group = await call<ConversationView>("chat.conversation.create", {
      kind: "group", allowsGuests: true, people: ["grace", "bob"],
    }, as("hedy"));
    const conversation = group.id;
    const owners = async () => (await call<{ id: string; isOwner?: boolean }[]>("chat.member.list", { conversation }, as("hedy")))
      .filter(member => member.isOwner).map(member => member.id);
    assert.equal(group.may.manageRoles.allowed, false);
    if (!automatic) {
      assert.deepEqual(await owners(), []);
      for (const user of ["grace", "bob"]) {
        const [invite] = await call<{ id: string }[]>("chat.invitation.list", {}, as(user));
        await call("chat.invitation.respond", { invitation: invite.id, accept: true }, as(user));
      }
    }
    const owner = automatic ? "bob" : "grace";
    assert.deepEqual(await owners(), [owner]);
    const view = await call<ConversationView>("chat.conversation.get", { conversation }, as(owner));
    assert.equal(view.may.manageRoles.allowed, true);
    assert.equal(view.may.changeAvatar?.allowed, true);
    const successor = automatic ? "grace" : "bob";
    await call("chat.member.update", { conversation, user: successor, role: "owner" }, as(owner));
    assert.deepEqual(await owners(), [successor]);
  });
}

test("sanitizeConversationAvatar validates raster images, strips PNG text metadata, and rejects SVG/GIF/oversized", () => {
  const pngWithMeta = makePng(32, 32, [15, 157, 88], "secret-exif-comment");
  const clean = sanitizeConversationAvatar(pngWithMeta.toString("base64"));
  assert.match(clean.avatarKey, CHAT_CONVERSATION_AVATAR_KEY);
  assert.equal(clean.mediaType, "image/png");
  assert.equal(clean.bytes.includes(Buffer.from("secret-exif-comment")), false);

  // SVG payload rejected
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
  assert.throws(() => sanitizeConversationAvatar(svg), (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input");

  // GIF rejected (PNG/JPEG/WebP only)
  const gif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;", "binary").toString("base64");
  assert.throws(() => sanitizeConversationAvatar(gif), (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input");

  // Oversized payload (> 2 MB) rejected
  const huge = Buffer.alloc(2 * 1024 * 1024 + 64, 0xff).toString("base64");
  assert.throws(() => sanitizeConversationAvatar(huge), (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input");
});

test("the list reads visible profiles once and fills a collage past erased joiners in pages", async () => {
  const { call, repository, roles, memberships } = chatFor(homeserver.url);
  const group = await call<ConversationView>("chat.conversation.create", { kind: "group", people: ["bob", "mei"] }, as("grace"));
  const ids = Array.from({ length: 9997 }, (_, i) => `member-${i}`);
  const member = (await repository.member("acme", group.id, "bob"))!;
  await repository.atomically("acme", async store => {
    for (const [i, user] of ids.entries()) {
      roles.set(user, "member");
      await store.putMember({ ...member, user, addedAt: i + 1 });
    }
  });
  const reads: number[] = [];
  const erased = new Set<string>();
  memberships.memberLabels = async (workspace, users) => {
    reads.push(users.length);
    return {
      roles: await memberships.roles!(workspace, users),
      displays: new Map(users.map(userId => [userId, { userId, name: userId, state: erased.has(userId) ? "erased" : "active" }])),
    };
  };
  const list = async () => (await call<ConversationView[]>("chat.conversation.list", { ids: [group.id] }, as("grace")))[0]!;
  const view = await list();
  assert.equal(view.memberCount, 10_000);
  assert.equal(view.people.length, 50);
  assert.deepEqual(view.avatarPeople?.map(person => person.id), ids.slice(0, 9));
  assert.deepEqual(reads, [50]);

  reads.length = 0;
  for (const id of ids.slice(0, 47)) erased.add(id);
  const changed = await list();
  assert.deepEqual(changed.avatarPeople?.map(person => person.id), ids.slice(47, 56));
  assert.deepEqual(reads, [50, 49]);

  reads.length = 0;
  const common = await call<CommonConversations>("chat.conversation.common", { user: "bob" }, as("grace"));
  assert.deepEqual(common.items[0]?.avatarPeople?.map(person => person.id), ids.slice(47, 56));
  assert.ok(reads.every(count => count <= 10));

  const suggestions = await call<RecipientSearchResult>("chat.recipient.search", { kinds: ["conversation"] }, as("grace"));
  assert.deepEqual(suggestions.results[0]?.avatarPeople, common.items[0]?.avatarPeople);
});

test("a departed direct peer still has a privacy-filtered label without an active role", async () => {
  const { call, roles, memberships } = chatFor(homeserver.url);
  const dm = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, as("grace"));
  roles.delete("bob");
  memberships.memberDisplay = async () => new Map([["bob", { userId: "bob", name: "Former member", state: "departed" }]]);
  const view = await call<ConversationView>("chat.conversation.get", { conversation: dm.id }, as("grace"));
  assert.equal(view.peerDeparted, true);
  assert.equal(view.peerState, "departed");
  assert.deepEqual(view.people.find(person => person.id === "bob"), { id: "bob", name: "Former member", state: "departed" });
});

test("group & space avatars: stable 9-member order, cover set/clear, group manager inheritance, org admin override, and promotion", async () => {
  const avatars = createConversationAvatarStore();
  const setup = chatFor(homeserver.url, {}, { avatars: () => avatars });
  const { call, chat } = setup;
  const coverBlue = makePng(48, 48, [26, 115, 232]).toString("base64");
  const coverGreen = makePng(48, 48, [15, 157, 88]).toString("base64");

  // 1. Group conversation created by ordinary member Grace: stable avatarPeople order across all readers.
  const group = await call<ConversationView>("chat.conversation.create", {
    kind: "group",
    people: ["bob", "mei"],
  }, as("grace"));
  assert.equal(group.avatarUrl, undefined);
  assert.equal(group.may.changeAvatar?.allowed, true);

  const bobView = await call<ConversationView>("chat.conversation.get", { conversation: group.id }, as("bob"));
  assert.deepEqual(
    group.avatarPeople?.map((p) => p.id),
    bobView.avatarPeople?.map((p) => p.id),
    "Every member sees the exact same join-order avatarPeople for the default collage",
  );
  assert.equal(bobView.may.changeAvatar?.allowed, false);
  assert.equal(bobView.may.changeAvatar?.allowed === false && bobView.may.changeAvatar.why, "groupManagers");

  // Non-manager Bob is refused.
  assert.equal(await refusal(call("chat.conversation.avatar.set", { conversation: group.id, content: coverBlue }, as("bob"))), "forbidden");

  // Creator Grace sets a custom cover.
  const withCover = await call<ConversationView>("chat.conversation.avatar.set", { conversation: group.id, content: coverBlue }, as("grace"));
  assert.ok(withCover.avatarUrl?.startsWith(`${CHAT_CONVERSATION_AVATARS}/${encodeURIComponent(group.id)}/`));
  const coverKey = withCover.avatarUrl!.split("/").pop()!;
  assert.match(coverKey, CHAT_CONVERSATION_AVATAR_KEY);

  // Authorized members can read the cover; non-members and wrong keys are denied.
  assert.equal(await chat.canReadAvatar("acme", "grace", group.id, coverKey), true);
  assert.equal(await chat.canReadAvatar("acme", "bob", group.id, coverKey), true);
  assert.equal(await chat.canReadAvatar("acme", "lee", group.id, coverKey), false);
  assert.equal(await chat.canReadAvatar("acme", "grace", group.id, "0".repeat(64) + ".png"), false);

  // Timeline records an avatar update notice.
  const afterSet = await call<{ messages: ChatMessage[] }>("chat.message.list", { conversation: group.id }, as("grace"));
  assert.ok(afterSet.messages.some((m) => m.notice?.kind === "avatar" && m.notice.action === "set" && m.notice.by === "grace"));

  // With no appointed manager left, the first eligible member succeeds Grace.
  await call("chat.conversation.leave", { conversation: group.id }, as("grace"));
  // Both bob and mei were added at creation with the same `addedAt`, so tie-breaker `user_id` picks "bob" first.
  const bobAfterLeave = await call<ConversationView>("chat.conversation.get", { conversation: group.id }, as("bob"));
  const meiAfterLeave = await call<ConversationView>("chat.conversation.get", { conversation: group.id }, as("mei"));
  assert.equal(bobAfterLeave.may.changeAvatar?.allowed, true);
  assert.equal(meiAfterLeave.may.changeAvatar?.allowed, false);

  // Inherited manager Bob replaces the cover.
  const replaced = await call<ConversationView>("chat.conversation.avatar.set", { conversation: group.id, content: coverGreen }, as("bob"));
  assert.notEqual(replaced.avatarUrl, withCover.avatarUrl);
  // Previous blob was cleaned up.
  assert.equal(await avatars.read("acme", group.id, coverKey), undefined);
  const newKey = replaced.avatarUrl!.split("/").pop()!;
  assert.ok(await avatars.read("acme", group.id, newKey));

  // Promoting the group to a space preserves the uploaded cover.
  const promoted = await call<ConversationView>("chat.conversation.update", { conversation: group.id, space: true, name: "Promoted Team" }, as("bob"));
  assert.equal(promoted.kind, "space");
  assert.equal(promoted.avatarUrl, replaced.avatarUrl);

  // Clearing restores the default collage and removes the blob.
  const cleared = await call<ConversationView>("chat.conversation.avatar.clear", { conversation: group.id }, as("bob"));
  assert.equal(cleared.avatarUrl, undefined);
  assert.equal(await avatars.read("acme", group.id, newKey), undefined);

  // 2. Organization admin (Ada, owner) can manage covers on a space even when not a space manager, and discoverable spaces expose covers.
  const room = await call<ConversationView>("chat.conversation.create", {
    kind: "space",
    name: "Design Ops",
    people: ["bob", "ada"],
    discoverable: true,
  }, as("grace"));
  // Bob is a regular member, not space manager -> refused.
  assert.equal(await refusal(call("chat.conversation.avatar.set", { conversation: room.id, content: coverBlue }, as("bob"))), "forbidden");
  // Organization owner Ada (not a space manager) -> allowed!
  const adminSet = await call<ConversationView>("chat.conversation.avatar.set", { conversation: room.id, content: coverBlue }, as("ada"));
  assert.ok(adminSet.avatarUrl);
  const common = await call<CommonConversations>("chat.conversation.common", { user: "bob" }, as("ada"));
  const covered = common.items.find(item => item.id === room.id)!;
  assert.equal(covered.avatarUrl, adminSet.avatarUrl);
  assert.equal(covered.avatarPeople, undefined);
  const recipients = await call<RecipientSearchResult>("chat.recipient.search", { query: room.name }, as("ada"));
  const suggestion = recipients.results.find(entry => entry.id === room.id);
  assert.equal(suggestion?.picture, adminSet.avatarUrl);
  assert.equal(suggestion?.avatarPeople, undefined);
  const roomKey = adminSet.avatarUrl!.split("/").pop()!;

  // Non-member Mei browsing discoverable spaces sees avatarUrl & avatarPeople and can read the cover.
  const browsed = await call<{ id: string; avatarUrl?: string; avatarPeople?: { id: string }[] }[]>("chat.conversation.browse", {}, as("mei"));
  const listed = browsed.find((s) => s.id === room.id);
  assert.ok(listed);
  assert.equal(listed.avatarUrl, adminSet.avatarUrl);
  assert.ok((listed.avatarPeople?.length ?? 0) >= 3);
  assert.equal(await chat.canReadAvatar("acme", "mei", room.id, roomKey), true);
  // Guest Hedy cannot read discoverable space cover.
  assert.equal(await chat.canReadAvatar("acme", "hedy", room.id, roomKey), false);

  // 3. Direct messages refuse custom covers.
  const dm = await call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, as("grace"));
  assert.equal(dm.may.changeAvatar?.allowed, false);
  assert.equal(await refusal(call("chat.conversation.avatar.set", { conversation: dm.id, content: coverBlue }, as("grace"))), "forbidden");
});
