import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ALICE, BOB, inbound, nativeMailServer, until } from "./testing-mail-native.ts";

const list = "desk@openworkspace.test";
const peerAddress = "client@remote-peer.test";

for (const engine of ["sqlite", "postgres"] as const) {
  test("BP25 native group mail, reply routing and scoped mail controls on " + engine, { timeout: 120_000 }, async t => {
    const fixture = await nativeMailServer(t, engine);
    if (!fixture) return;
    const { srv, ok, hedy, ada, grace, peer, smtpPort } = fixture;
    const skill = { name: "admin-group-mail" };
    const guide = await ok<{ text: string }>("workspace.skills.get", skill);
    assert.match(guide.text, /mail\.external\.get/);
    assert.match(guide.text, /mail\.external\.set/);
    assert.match(guide.text, /scope: address/);
    assert.equal((await srv.capability("workspace.skills.get", skill, ada)).status, 404);
    const assistant = (await srv.app("Administrator assistant", hedy, "read write administer")).headers;
    const call = async (name: string, args: object) => (await srv.mcp("tools/call", { name, arguments: args }, assistant)).body;
    const target = { scope: "user", id: "grace" };
    const closed = await call("mail_external_get", target);
    assert.ok(closed.error || closed.result.isError);
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
    const tool = async (name: string, args: object) => {
      const result = await call(name, args);
      assert.ok(!result.error && !result.result.isError, result.error?.message ?? result.result?.content[0].text);
      return JSON.parse(result.result.content[0].text);
    };
    const before = await tool("mail_external_get", target);
    await tool("mail_external_set", { ...target, ...before.own, outbound: false, version: before.version });
    const changed = await tool("mail_external_get", target);
    assert.equal(changed.effective.outbound, false);
    assert.equal(changed.sources.outbound.layer, "user");
    await tool("mail_external_set", { ...target, ...before.own, version: changed.version });
    assert.deepEqual((await ok<{ own: object }>("mail.external.get", target)).own, before.own);
    const { id } = await ok<{ id: string }>("organization.group.create", {
      name: "Service desk", email: list,
      settings: { joinPolicy: "invited_only", postPolicy: "members", distributionEnabled: true, moderationPolicy: "none" },
    });
    for (const member of ["ada", "grace"]) {
      await ok("organization.group.member.add", { id, kind: "user", member, role: member === "ada" ? "manager" : "member" });
    }
    type View = {
      groupId?: string; address?: string; reviewHash?: string;
      review?: { distributionEnabled: boolean; selfJoin: boolean; total: number; members: {
        name: string; role: string; hasMailbox: boolean; subscribed: boolean; personalOutbound: boolean; sendAs: string;
      }[] };
      version: string; effective: { inbound: string; outbound: boolean }; identities: { address: string; outbound: boolean }[];
      sources: { inbound: { layer: string; names: string[] } };
    };
    const get = (scope: string, id?: string) => ok<View>("mail.external.get", { scope, id });
    const set = async (scope: string, id: string, fields: object) =>
      ok<View>("mail.external.set", { scope, id, version: (await get(scope, id)).version, ...fields });
    const address = (inbound: string, fields = {}) => set("address", id, {
      inbound, options: { sendAs: "managers", reply: "group" }, ...fields,
    });
    const send = (to: string, subject: string) => ({ mailbox: ALICE, to: [to], subject, text: "Group test", groupFrom: id });
    const inbox = async (mailbox: string, subject: string) => {
      const user = mailbox === ALICE ? ada : grace;
      const { messages } = await until(() => ok<{ messages: { subject: string; id: string }[] }>(
        "mail.message.search", { mailbox, folder: "inbox" }, user), found => found.messages.some(m => m.subject === subject), 8_000);
      return messages.find(m => m.subject === subject)!.id;
    };
    assert.equal((await srv.capability("mail.external.get", { scope: "organization" }, ada)).status, 403);
    // The same id selects two different policies. Address options must never change the members' mailboxes.
    const members = await get("group", id);
    const wrongScope = await srv.capability("mail.external.set", {
      scope: "group", id, version: members.version, inbound: "internal",
      options: { active: true, sendAs: "managers", reply: "group" },
    }, hedy);
    assert.equal(wrongScope.status, 400);
    assert.deepEqual(await get("group", id), members);
    const exact = await tool("mail_external_get", { scope: "address", id: list.toUpperCase() });
    assert.equal(exact.groupId, id);
    assert.equal(exact.address, list);
    assert.equal(exact.review.total, 3);
    assert.equal(exact.review.complete, true);
    assert.equal(exact.matchedGroup.by, "exactEmail");
    assert.equal(exact.review.distributionEnabled, true);
    assert.equal(exact.review.selfJoin, false);
    assert.ok(exact.review.members.every((m: { sendAs: string }) => m.sendAs === "off"));
    const write = { scope: "address", id, version: exact.version, expectedAddress: list, options: { active: true, sendAs: "managers", reply: "group" } };
    assert.equal((await srv.capability("mail.external.get", { scope: "address", id: "desk" }, hedy)).status, 400);
    assert.equal((await srv.capability("mail.external.get", { scope: "address", id: list }, grace)).status, 403);
    assert.equal((await srv.capability("mail.external.set", { ...write, id: list }, hedy)).status, 400);
    assert.equal((await srv.capability("mail.external.set", { ...write, expectedAddress: "another@openworkspace.test" }, hedy)).status, 409);
    assert.equal((await get("address", id)).version, exact.version);
    await address("replies");
    assert.equal((await srv.capability("mail.external.set", write, hedy)).status, 409);
    const preview = (await get("address", list)).review!;
    assert.equal(preview.members.find(m => m.role === "manager")?.sendAs, "external");
    assert.equal(preview.members.find(m => m.role === "member")?.sendAs, "off");
    assert.equal(preview.members.find(m => m.role === "owner")?.hasMailbox, false);
    assert.ok(!JSON.stringify(preview).includes("@"));
    const original = await get("user", "ada");
    assert.equal(original.identities[0]?.address, list);
    assert.deepEqual((await get("user", "grace")).identities, []);
    assert.equal((await srv.capability("mail.message.send", { ...send(peerAddress, "Unauthorized"), mailbox: BOB }, grace)).status, 403);
    await ok("mail.message.send", send(peerAddress, "Customer request"), ada);
    const [sent] = await until(async () => peer.received, items => items.length > 0, 8_000);
    assert.equal(sent.mailFrom, list);
    assert.match(sent.data, /^From: .*desk@openworkspace\.test/im);
    assert.match(sent.data, /^Reply-To: .*desk@openworkspace\.test/im);
    assert.ok(!sent.data.includes(ALICE) && !sent.data.includes(BOB));
    const messageId = /^Message-ID:\s*<([^>]+)>/im.exec(sent.data)?.[1];
    assert.ok(messageId);
    assert.match(await inbound(smtpPort, peerAddress, list, "Re: Forged subject"), /^550/);
    assert.match(await inbound(smtpPort, "elsewhere@remote-peer.test", list, "Other recipient", messageId), /^550/);
    assert.match(await inbound(smtpPort, peerAddress, list, "Mismatched author", messageId, "other@remote-peer.test"), /^550/);
    assert.match(await inbound(smtpPort, peerAddress, list, "Customer reply", messageId), /^250/);
    const originalReply = await inbox(ALICE, "Customer reply");
    const peerCopy = await inbox(BOB, "Customer reply");
    const inboundThread = async (mailbox: string, message: string) => (await ok<{ messages: { replyFrom?: string }[] }>(
      "mail.thread.get", { mailbox, message }, mailbox === ALICE ? ada : grace)).messages.at(-1);
    assert.equal((await inboundThread(ALICE, originalReply))?.replyFrom, id);
    assert.equal((await inboundThread(BOB, peerCopy))?.replyFrom, undefined);
    await ok("mail.message.reply", { mailbox: ALICE, message: originalReply, groupFrom: id, text: "Thanks" }, ada);
    await until(async () => peer.received, items => items.length >= 2, 8_000);
    assert.equal(peer.received[1].mailFrom, list);
    assert.deepEqual(peer.received[1].rcptTo, [peerAddress]);
    assert.match(peer.received[1].data, /^In-Reply-To:/im);
    const topics = await ok<{ id: string }[]>("organization.group.topic.list", { groupId: id });
    assert.equal(topics.length, 1);
    await address("internal");
    assert.match(await inbound(smtpPort, peerAddress, list, "Blocked reply", messageId), /^550/);
    await ok("mail.message.send", { mailbox: ALICE, to: [list], subject: "Internal list", text: "Team" }, ada);
    const copy = await inbox(BOB, "Internal list");
    const thread = await ok<{ messages: { to: string[]; replyTo: string[] }[] }>("mail.thread.get", { mailbox: BOB, message: copy }, grace);
    assert.deepEqual(thread.messages[0].to, [list]);
    assert.deepEqual(thread.messages[0].replyTo, [list]);
    await ok("mail.message.reply", { mailbox: BOB, message: copy, text: "Back to group" }, grace);
    await inbox(ALICE, "Re: Internal list");
    assert.equal((await ok<unknown[]>("organization.group.topic.list", { groupId: id })).length, 2);
    await address("domains", { domains: ["remote-peer.test"] });
    assert.match(await inbound(smtpPort, "other@unlisted.test", list, "Unknown domain"), /^550/);
    assert.match(await inbound(smtpPort, peerAddress, list, "Known domain"), /^250/);
    await inbox(BOB, "Known domain");
    await address("all", { outbound: false });
    assert.match(await inbound(smtpPort, "client@another.test", list, "New ticket"), /^250/);
    await inbox(ALICE, "New ticket");
    assert.equal((await srv.capability("mail.message.send", send(peerAddress, "Outbound denied"), ada)).status, 403);
    await ok("mail.message.send", send(BOB, "Internal from desk"), ada);
    await inbox(BOB, "Internal from desk");
    await address("all");
    const department = await ok<{ id: string }>("organization.department.create", { name: "Operations" });
    const child = await ok<{ id: string }>("organization.department.create", { name: "East", parentId: department.id });
    await ok("organization.member.departments.set", { userId: "ada", primaryDepartmentId: child.id });
    const reviewed = await tool("mail_external_get", { scope: "address", id: list });
    assert.match(reviewed.reviewHash, /^[a-f0-9]{64}$/);
    await set("department", department.id, { inbound: "internal", outbound: false });
    // A department change affects a manager's ability to send without editing the address.
    const latest = await get("address", id);
    assert.equal(latest.version, reviewed.version);
    assert.notEqual(latest.reviewHash, reviewed.reviewHash);
    const staleReview = { ...write, version: reviewed.version, expectedReview: reviewed.reviewHash, inbound: "internal" };
    assert.equal((await srv.capability("mail.external.set", staleReview, hedy)).status, 409);
    assert.deepEqual(await get("address", id), latest);
    const inherited = await get("user", "ada");
    assert.equal(inherited.effective.inbound, "internal");
    assert.equal(inherited.sources.inbound.layer, "department");
    assert.equal(inherited.identities[0].outbound, false);
    const manager = (await get("address", list)).review!.members.find(m => m.role === "manager");
    assert.equal(manager?.personalOutbound, false);
    assert.equal(manager?.sendAs, "internal");
    assert.match(await inbound(smtpPort, peerAddress, ALICE, "Private"), /^550/);
    assert.equal((await srv.capability("mail.message.send", send(peerAddress, "Person denied"), ada)).status, 403);
    await set("group", id, { inbound: "replies", outbound: true });
    assert.equal((await get("user", "ada")).sources.inbound.layer, "group");
    await set("user", "ada", { inbound: "all", outbound: true });
    assert.equal((await get("user", "ada")).sources.inbound.layer, "user");
    assert.match(await inbound(smtpPort, peerAddress, ALICE, "Personal override"), /^250/);
    await inbox(ALICE, "Personal override");
    await set("user", "ada", {});
    assert.equal((await get("user", "ada")).effective.inbound, "replies");
    await ok("mail.message.send", { mailbox: ALICE, to: [peerAddress], subject: "Personal", text: "Question" }, ada);
    const personal = await until(async () => peer.received.find(mail => mail.mailFrom === ALICE && mail.rcptTo.includes(peerAddress)), Boolean, 8_000);
    const personalId = /^Message-ID:\s*<([^>]+)>/im.exec(personal!.data)?.[1];
    assert.ok(personalId);
    assert.match(await inbound(smtpPort, peerAddress, ALICE, "Wrong address", messageId), /^550/);
    assert.match(await inbound(smtpPort, peerAddress, ALICE, "Personal reply", personalId), /^250/);
    await inbox(ALICE, "Personal reply");
    // A visible list may explicitly direct a customer's reply back into the
    // discussion. Internal subscribers and hidden recipients are not published.
    await address("replies");
    const mixed = await ok<{ messageId: string }>("mail.message.send", {
      mailbox: ALICE, to: [list], cc: [peerAddress], subject: "Mixed audience", text: "Feedback welcome",
    }, ada);
    const shared = await until(async () => peer.received.find(item => item.data.includes(mixed.messageId)), Boolean, 8_000);
    assert.match(shared!.data, /^Reply-To: .*desk@openworkspace\.test/im);
    assert.match(shared!.data, /^To: .*desk@openworkspace\.test/im);
    assert.doesNotMatch(shared!.data, /^To: .*bob@openworkspace\.test/im);
    const topicsBefore = await ok<unknown[]>("organization.group.topic.list", { groupId: id });
    assert.match(await inbound(smtpPort, peerAddress, list, "Customer feedback", mixed.messageId), /^250/);
    await inbox(BOB, "Customer feedback");
    assert.equal((await ok<unknown[]>("organization.group.topic.list", { groupId: id })).length, topicsBefore.length);
    assert.match(await inbound(smtpPort, "uninvited@remote-peer.test", list, "Not invited", mixed.messageId), /^550/);
    const blind = await ok<{ messageId: string }>("mail.message.send", {
      mailbox: ALICE, to: [peerAddress], bcc: [list], subject: "Private list", text: "No reply to the list",
    }, ada);
    const hidden = await until(async () => peer.received.find(item => item.data.includes(blind.messageId)), Boolean, 8_000);
    assert.doesNotMatch(hidden!.data, /desk@openworkspace\.test/i);
    assert.match(await inbound(smtpPort, peerAddress, list, "Blind copy", blind.messageId), /^550/);
    const mcp = (await srv.mcp("tools/call", { name: "mail_group_identities", arguments: {} }, ada)).body.result as {
      isError?: boolean; content: { text: string }[];
    };
    assert.ok(!mcp.isError, mcp.content[0].text);
    assert.equal(JSON.parse(mcp.content[0].text).identities[0].address, list);
    const saved = await ok<{ draft: { id: string } }>("mail.draft.save", send(BOB, "Team draft"), ada);
    const draft = { mailbox: ALICE, draft: saved.draft.id };
    const reopened = await ok<{ draft: { from: string; groupFrom: string } }>("mail.draft.get", draft, ada);
    assert.equal(reopened.draft.from, list);
    assert.equal(reopened.draft.groupFrom, id);
    assert.equal((await srv.capability("mail.draft.send", draft, ada)).status, 409);
    await ok("mail.draft.send", { ...draft, groupFrom: id }, ada);
    await inbox(BOB, "Team draft");
    await ok("mail.gateway.set", { enabled: true, host: peer.host, port: peer.port, security: "none" });
    const relayed = await ok<{ state: string }>("mail.message.send", send(peerAddress, "Team relay"), ada);
    assert.equal(relayed.state, "submitted");
    const copies = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: ALICE, folder: "sent", subject: "Team relay" }, ada);
    assert.ok(copies.messages.some(copy => copy.subject === "Team relay"));
    await ok("mail.gateway.set", { enabled: false });
    const stale = await get("address", id);
    await address("internal", { options: { sendAs: "members", reply: "managers" } });
    assert.equal((await srv.capability("mail.external.set", {
      scope: "address", id, version: stale.version, options: { sendAs: "members", reply: "sender" },
    }, fixture.hedy)).status, 409);
    await ok("mail.message.send", { mailbox: BOB, to: [list], subject: "Managers only", text: "Private question" }, grace);
    const question = await inbox(ALICE, "Managers only");
    const read = async (message: string) => (await ok<{ messages: { replyTo: string[]; from: string; to: string[] }[] }>(
      "mail.thread.get", { mailbox: ALICE, message }, ada)).messages[0];
    assert.deepEqual((await read(question)).replyTo, [ALICE]);
    await ok("mail.message.send", { mailbox: BOB, to: [ALICE], groupFrom: id, subject: "Member sending", text: "Example" }, grace);
    assert.equal((await read(await inbox(ALICE, "Member sending"))).from, list);
    await address("all", { options: { sendAs: "managers", reply: "custom", replyAddress: BOB } });
    assert.deepEqual((await get("user", "grace")).identities, []);
    await ok("mail.message.send", { mailbox: BOB, to: [list], subject: "Reply override", text: "Override" }, grace);
    const custom = await inbox(ALICE, "Reply override");
    assert.deepEqual((await read(custom)).replyTo, [BOB]);
    await ok("mail.message.reply", { mailbox: ALICE, message: custom, text: "Private response" }, ada);
    await inbox(BOB, "Re: Reply override");
    await address("all", { options: { sendAs: "managers", reply: "sender" } });
    await ok("mail.message.send", { mailbox: BOB, to: [list], subject: "Reply privately", text: "Direct" }, grace);
    const sender = await inbox(ALICE, "Reply privately");
    assert.deepEqual((await read(sender)).replyTo, []);
    const direct = await ok<{ recipients: { address: string }[] }>("mail.message.reply", { mailbox: ALICE, message: sender, text: "For sender" }, ada);
    assert.deepEqual(direct.recipients.map(item => item.address), [BOB]);
    await inbox(BOB, "Re: Reply privately");
    const all = await ok<{ recipients: { address: string }[] }>("mail.message.reply", { mailbox: ALICE, message: sender, all: true, text: "For all" }, ada);
    assert.ok(all.recipients.some(person => person.address === BOB));
    await inbox(ALICE, "Re: Reply privately");
    await ok("organization.group.member.role.set", { id, userId: "ada", role: "member" });
    assert.equal((await srv.capability("mail.message.send", send(BOB, "Revoked"), ada)).status, 403);
    assert.deepEqual((await get("user", "ada")).identities, []);
    // The gateway may be retried after an individual mailbox temporarily failed.
    const retry = async (messageDigest: string) => {
      const response = await srv.call("POST", "/internal/mail-gateway/v1/message", {
        workspace: "default", address: list, sender: peerAddress, author: peerAddress,
        messageId: "retry@remote-peer.test", subject: "Retry", text: "Test", messageDigest,
        inbox: true, authenticationFailed: false, inReplyTo: [], recipients: [list],
      }, { authorization: "Bearer " + fixture.internalSecret });
      assert.equal(response.status, 200);
      return response.body.members as string[];
    };
    assert.deepEqual((await retry("a".repeat(64))).sort(), [ALICE, BOB].sort());
    assert.deepEqual(await retry("b".repeat(64)), []);
    // The list policy does not opt members back in or bypass moderation.
    await ok("organization.group.preference.update", { id, subscription: "none" }, grace);
    assert.deepEqual(await retry("a".repeat(64)), [ALICE]);
    assert.match(await inbound(smtpPort, peerAddress, list, "Subscription check"), /^250/);
    await inbox(ALICE, "Subscription check");
    const delivery = await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: BOB, subject: "Subscription check" }, grace);
    assert.equal(delivery.messages.length, 0);
    await ok("organization.group.preference.update", { id, subscription: "each" }, grace);
    await ok("organization.group.settings.update", { id, settings: { moderationPolicy: "all_messages" } });
    assert.match(await inbound(smtpPort, peerAddress, list, "Hold for review"), /^250/);
    const pending = (await ok<{ id: string; subject: string; moderationState: string }[]>("organization.group.topic.list", { groupId: id }))
      .find(topic => topic.subject === "Hold for review");
    assert.equal(pending?.moderationState, "pending");
    const held = await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: BOB, subject: "Hold for review" }, grace);
    assert.equal(held.messages.length, 0);
    const released = await ok<{ deliveredTo: string[] }>("organization.group.moderation.decide", {
      groupId: id, targetId: pending!.id, targetKind: "topic", decision: "approve",
    });
    assert.deepEqual(released.deliveredTo.sort(), [ALICE, BOB].sort());
    await address("all", { options: { active: false, sendAs: "members", reply: "group" } });
    assert.match(await inbound(smtpPort, peerAddress, list, "Paused"), /^550/);
    assert.deepEqual((await get("user", "ada")).identities, []);
    // A directory name cannot divert a real mailbox or an unowned address.
    for (const email of [BOB, peerAddress]) {
      const collision = await ok<{ id: string }>("organization.group.create", { name: "Collision " + email, email });
      assert.equal((await srv.capability("mail.external.set", {
        scope: "address", id: collision.id, version: "0", options: { active: false, sendAs: "off", reply: "sender" },
      }, hedy)).status, 400);
      const sent = await ok<{ recipients: { address: string }[] }>("mail.message.send", {
        mailbox: ALICE, to: [email], subject: "Direct " + email, text: "Not a post",
      }, ada);
      assert.equal(sent.recipients[0].address, email);
      assert.deepEqual(await ok("organization.group.topic.list", { groupId: collision.id }), []);
    }
    await inbox(BOB, "Direct " + BOB);
    assert.equal((await srv.capability("mail.external.set", {
      scope: "user", id: "ada", inbound: "all", version: (await get("user", "ada")).version,
    }, ada)).status, 403);
  });
}
