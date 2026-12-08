import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ChatMessage, ChatPolicyView, ConversationView, RemoveMessageResult } from "@open-workspace/chat-contracts";
import { firstFace } from "@open-workspace/core/agent-face";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import type { ChatTargets } from "@open-workspace/server-core/chat-targets";
import { chatForwarding } from "./forward.ts";
import { privateChannelInbox } from "./private-channel-inbox.ts";
import { chatSettings } from "./settings.ts";
import { as, chatFor, startHomeserver } from "./testing-setup.ts";

let homeserver: Awaited<ReturnType<typeof startHomeserver>>;
before(async () => { homeserver = await startHomeserver(); });
after(async () => { await homeserver.stop(); });

const refusal = async (work: Promise<unknown>): Promise<WorkspaceError> => {
  try { await work; } catch (error) {
    if (error instanceof WorkspaceError) return error;
    throw error;
  }
  assert.fail("expected WorkspaceError");
};

const personRef = (id: string, conversation: string) => ({
  kind: "person" as const,
  id,
  resource: { workspace: "acme", type: "chat.conversation", id: conversation },
});

async function space(setup: ReturnType<typeof chatFor>, people: string[]) {
  return setup.call<ConversationView>("chat.conversation.create", { kind: "space", name: "Recall Lab", people }, as("ada"));
}

test("CHAT-112: settings defaults, ConversationView.takeBack, and org-only chat.policy.update", async () => {
  const configuration = createConfiguration({
    definitions: chatSettings.map((definition) => ({ ...definition, module: "chat" })),
    deployment: { values: new Map(), unknown: [] },
    repository: memoryConfig(),
    secrets: {
      write: async (value) => value,
      read: async (ref) => ref,
    },
  });
  const setup = chatFor(homeserver.url, {}, { configuration });
  const initial = await setup.call<ChatPolicyView>("chat.policy.get", {}, as("ada"));
  assert.equal(initial.messageTakeBack, "remove");
  assert.equal(initial.recallWindowMinutes, 1440);
  assert.equal(initial.recallReedit, true);
  assert.equal(initial.recallReeditMinutes, 5);

  const room = await space(setup, ["grace"]);
  assert.deepEqual(room.takeBack, { mode: "remove", windowMinutes: 1440, reedit: true, reeditMinutes: 5 });

  // Org-only recall fields must be rejected when departmentId is supplied.
  for (const field of [
    { messageTakeBack: "recall" },
    { recallWindowMinutes: 60 },
    { recallReedit: false },
    { recallReeditMinutes: 10 },
  ]) {
    const err = await refusal(setup.call("chat.policy.update", { departmentId: "dept-sales", ...field }, as("ada")));
    assert.equal(err.code, "invalid_input");
    assert.equal(err.message, "Message take-back policy is set for the whole organization, not per department.");
  }

  // Schema bounds reject out-of-range values.
  assert.equal((await refusal(setup.call("chat.policy.update", { recallWindowMinutes: 1 }, as("ada")))).code, "invalid_input");
  assert.equal((await refusal(setup.call("chat.policy.update", { recallWindowMinutes: 10081 }, as("ada")))).code, "invalid_input");
  assert.equal((await refusal(setup.call("chat.policy.update", { recallReeditMinutes: 0 }, as("ada")))).code, "invalid_input");
  assert.equal((await refusal(setup.call("chat.policy.update", { recallReeditMinutes: 61 }, as("ada")))).code, "invalid_input");

  // Updating org-wide succeeds through configuration service.
  await setup.call("chat.policy.update", {
    messageTakeBack: "recall",
    recallWindowMinutes: 120,
    recallReedit: false,
    recallReeditMinutes: 10,
  }, as("ada"));
  assert.equal(await configuration.value("chat.messageTakeBack", { organization: "acme" }), "recall");
  assert.equal(await configuration.value("chat.recallWindowMinutes", { organization: "acme" }), 120);
  assert.equal(await configuration.value("chat.recallReedit", { organization: "acme" }), false);
  assert.equal(await configuration.value("chat.recallReeditMinutes", { organization: "acme" }), 10);
});

test("CHAT-112 & CHAT-113: remove mode removes at any time without recalledText; recall mode enforces window, returns recalledText once, clears metadata, and preserves historical kind/mode", async () => {
  let clock = Date.now();
  const setup = chatFor(homeserver.url, {}, { now: () => clock });
  const room = await space(setup, ["grace", "bob"]);

  // 1. Default remove mode: author removes even 30 days later, no recalledText.
  const oldMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Old remove-mode message" }, as("grace"));
  clock = oldMsg.sentAt + 30 * 24 * 60 * 60_000;
  const removedRes = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: oldMsg.id }, as("grace"));
  assert.deepEqual(removedRes, { conversation: room.id, message: oldMsg.id, removed: true, mode: "remove" });
  const oldView = await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: oldMsg.id }, as("ada"));
  assert.deepEqual(oldView.removed, { at: clock, by: "author", kind: "remove", mode: "remove" });
  const locateRemoved = await setup.call<{ reason?: string }>("chat.message.locate", { conversation: room.id, message: oldMsg.id }, as("ada"));
  assert.equal(locateRemoved.reason, "That message was removed.");

  // 2. Switch to recall mode (window 1440m, reedit on).
  setup.settingsValues["chat.messageTakeBack"] = "recall";
  setup.settingsValues["chat.recallWindowMinutes"] = 1440;
  setup.settingsValues["chat.recallReedit"] = true;
  setup.drive.add("f-recall", "grace", "Budget.xlsx", ["ada", "bob"]);

  const sent = await setup.call<ChatMessage>("chat.message.send", {
    conversation: room.id,
    text: "Check @Ada Lovelace please",
    mentions: [{ ref: personRef("ada", room.id), start: 6, length: 13 }],
    everyone: true,
    files: ["f-recall"],
    meeting: { title: "Sync", link: "https://meet.example.test/abc" },
  }, as("grace"));
  await setup.call("chat.message.edit", {
    conversation: room.id,
    message: sent.id,
    text: "Edited for @Ada Lovelace",
    mentions: [{ ref: personRef("ada", room.id), start: 11, length: 13 }],
    everyone: true,
  }, as("grace"));
  await setup.call("chat.reaction.add", { conversation: room.id, message: sent.id, emoji: "👍" }, as("ada"));

  const storedBefore = await setup.repository.message("acme", sent.id);
  assert.ok(storedBefore?.editEvent, "edited message has editEvent");

  clock = sent.sentAt + 60_000; // 1 minute later (within 24h window)
  const recalled = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: sent.id }, as("grace"));
  assert.equal(recalled.removed, true);
  assert.equal(recalled.mode, "recall");
  assert.ok(recalled.recalledText);
  assert.equal(recalled.recalledText.text, "Edited for @Ada Lovelace");
  assert.equal(recalled.recalledText.everyone, true);
  assert.equal(recalled.recalledText.mentions.length, 1);
  assert.equal(recalled.recalledText.mentions[0].ref.id, "ada");

  // Both original eventId and editEvent were redacted on Matrix.
  const convRow = await setup.repository.conversation("acme", room.id);
  const afterProvider = await setup.provider.read("acme", convRow!.room!, [storedBefore!.eventId, storedBefore!.editEvent!]);
  assert.equal(afterProvider.size, 0, "both original and edit events redacted on Matrix");

  // Stored row cleared mentions, everyone, files, meeting, reactions, notifications.
  const storedAfter = await setup.repository.message("acme", sent.id);
  assert.equal(storedAfter?.removedKind, "recall");
  assert.equal(storedAfter?.removedMode, "recall");
  assert.deepEqual(storedAfter?.mentions, []);
  assert.equal(storedAfter?.everyone, false);
  assert.deepEqual(storedAfter?.files, []);
  assert.equal(storedAfter?.meeting, undefined);
  assert.equal((await setup.repository.reactions("acme", [sent.id])).length, 0);

  // Event payload carries kind: "recall".
  const removedEvents = setup.of("chat.message.removed");
  const lastEvent = removedEvents.at(-1)?.data as Record<string, unknown>;
  assert.equal(lastEvent.message, sent.id);
  assert.equal(lastEvent.by, "author");
  assert.equal(lastEvent.kind, "recall");

  // Locate reports recalled reason.
  const locateRecalled = await setup.call<{ reason?: string }>("chat.message.locate", { conversation: room.id, message: sent.id }, as("ada"));
  assert.equal(locateRecalled.reason, "the source location is unavailable: recalled by its author");

  // Switching org policy back to "remove" does not rewrite historical recalled message's kind/mode.
  setup.settingsValues["chat.messageTakeBack"] = "remove";
  const viewAfterSwitch = await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: sent.id }, as("ada"));
  assert.deepEqual(viewAfterSwitch.removed, { at: clock, by: "author", kind: "recall", mode: "recall" });

  // Idempotent retry (even after switching mode or after window expires) returns mode: "recall" and NO recalledText.
  setup.settingsValues["chat.messageTakeBack"] = "recall";
  clock += 48 * 60 * 60_000;
  const retry = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: sent.id }, as("grace"));
  assert.deepEqual(retry, { conversation: room.id, message: sent.id, removed: true, mode: "recall" });
  assert.equal(retry.recalledText, undefined);
});

test("CHAT-113 & CHAT-114: recall window enforcement, error formatting, reedit off, and file-only messages", async () => {
  let clock = Date.now();
  const setup = chatFor(homeserver.url, {
    "chat.messageTakeBack": "recall",
    "chat.recallWindowMinutes": 1440,
    "chat.recallReedit": true,
  }, { now: () => clock });
  const dm = await setup.call<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, as("ada"));

  const msg24h = await setup.call<ChatMessage>("chat.message.send", { conversation: dm.id, text: "Expires in 24h" }, as("grace"));
  clock = msg24h.sentAt + 1440 * 60_000 + 1;
  const err24h = await refusal(setup.call("chat.message.remove", { conversation: dm.id, message: msg24h.id }, as("grace")));
  assert.equal(err24h.code, "precondition_failed");
  assert.equal(err24h.message, "Messages can be recalled within 24 hours of sending.");
  assert.deepEqual(err24h.toBody().detail, { reason: "recall_window_passed", windowMinutes: 1440 });
  assert.equal(err24h.toBody().retryable, false);

  // 2 minutes formatting.
  setup.settingsValues["chat.recallWindowMinutes"] = 2;
  const err2m = await refusal(setup.call("chat.message.remove", { conversation: dm.id, message: msg24h.id }, as("grace")));
  assert.equal(err2m.message, "Messages can be recalled within 2 minutes of sending.");
  assert.deepEqual(err2m.toBody().detail, { reason: "recall_window_passed", windowMinutes: 2 });

  // 7 days formatting (10080 minutes).
  setup.settingsValues["chat.recallWindowMinutes"] = 10080;
  clock = msg24h.sentAt + 8 * 24 * 60 * 60_000;
  const err7d = await refusal(setup.call("chat.message.remove", { conversation: dm.id, message: msg24h.id }, as("grace")));
  assert.equal(err7d.message, "Messages can be recalled within 7 days of sending.");
  assert.deepEqual(err7d.toBody().detail, { reason: "recall_window_passed", windowMinutes: 10080 });

  // reedit = false omits recalledText.
  setup.settingsValues["chat.recallReedit"] = false;
  const noReeditMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: dm.id, text: "Secret text" }, as("grace"));
  clock = noReeditMsg.sentAt + 1000;
  const noReeditRes = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: dm.id, message: noReeditMsg.id }, as("grace"));
  assert.equal(noReeditRes.mode, "recall");
  assert.equal(noReeditRes.recalledText, undefined);

  // File-only message omits recalledText even when reedit = true.
  setup.settingsValues["chat.recallReedit"] = true;
  setup.drive.add("f-only", "grace", "Only.pdf", ["ada"]);
  const fileOnly = await setup.call<ChatMessage>("chat.message.send", { conversation: dm.id, text: "", files: ["f-only"] }, as("grace"));
  clock = fileOnly.sentAt + 1000;
  const fileOnlyRes = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: dm.id, message: fileOnly.id }, as("grace"));
  assert.equal(fileOnlyRes.mode, "recall");
  assert.equal(fileOnlyRes.recalledText, undefined);
});

test("CHAT-113 & CHAT-116: moderation fallback, non-messages, agent posts, and identity.undo", async () => {
  let clock = Date.now();
  const blockedApprovalIds = new Set<string>();
  const setup = chatFor(homeserver.url, {
    "chat.messageTakeBack": "recall",
    "chat.recallWindowMinutes": 5,
    "chat.recallReedit": true,
  }, {
    now: () => clock,
    approvalCards: async (_ctx, _conv, ids) => {
      const map = new Map();
      for (const id of ids) {
        if (blockedApprovalIds.has(id)) {
          map.set(id, {
            requestId: "req-1", stepId: "step-1", title: "Approve", requesterName: "Ada",
            summary: "Summary", status: "pending", canDecide: true, link: "/#/approvals/req-1",
          });
        }
      }
      return map;
    },
  });
  const room = await space(setup, ["grace", "bob"]); // ada is manager + owner

  // Space manager moderating another member's message past window -> by: "manager", kind: "remove", no recalledText.
  const graceMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Off-topic" }, as("grace"));
  const adaOwnMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Manager own old post" }, as("ada"));
  const adaUndoMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Manager undo post" }, as("ada"));
  clock = adaUndoMsg.sentAt + 10 * 60_000; // past 5m recall window

  const modRes = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: graceMsg.id }, as("ada"));
  assert.deepEqual(modRes, { conversation: room.id, message: graceMsg.id, removed: true, mode: "remove" });
  assert.deepEqual((await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: graceMsg.id }, as("ada"))).removed,
    { at: clock, by: "manager", kind: "remove", mode: "recall" });

  // Space manager removing their OWN old message falls back to manager moderation.
  const selfModRes = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: adaOwnMsg.id }, as("ada"));
  assert.deepEqual(selfModRes, { conversation: room.id, message: adaOwnMsg.id, removed: true, mode: "remove" });
  assert.deepEqual((await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: adaOwnMsg.id }, as("ada"))).removed,
    { at: clock, by: "manager", kind: "remove", mode: "recall" });

  // Space manager calling via identity.undo:* past window does NOT fall back to moderation.
  const undoCtx: ExecutionContext = { ...as("ada"), correlationId: "identity.undo:op-1" };
  const undoErr = await refusal(setup.call("chat.message.remove", { conversation: room.id, message: adaUndoMsg.id }, undoCtx));
  assert.equal(undoErr.code, "precondition_failed");
  assert.deepEqual(undoErr.toBody().detail, { reason: "recall_window_passed", windowMinutes: 5 });

  // Non-messages cannot be removed/recalled: approval card and meeting poll.
  const cardMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Approval card" }, as("ada"));
  blockedApprovalIds.add(cardMsg.id);
  assert.equal((await refusal(setup.call("chat.message.remove", { conversation: room.id, message: cardMsg.id }, as("ada")))).code, "invalid_input");

  const pollMsg = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Meeting poll" }, as("ada"));
  await setup.repository.putSpaceMeeting({
    workspace: "acme", id: "mtg-1", conversation: room.id, thread: pollMsg.id, state: "proposed",
    title: "Sync", durationMinutes: 30, askedBy: "ada", invitees: ["ada", "grace"], agenda: "",
    slots: [], votes: {}, pollMessageId: pollMsg.id, createdAt: clock, updatedAt: clock, version: 1,
  });
  assert.equal((await refusal(setup.call("chat.message.remove", { conversation: room.id, message: pollMsg.id }, as("ada")))).code, "invalid_input");

  // Agent posts: agent itself within window recalls (no recalledText); past window blocked; org admin moderates past window.
  const convRow = (await setup.repository.conversation("acme", room.id))!;
  const postAgent = async (id: string, text: string) => {
    const sent = await setup.provider.send("acme", convRow.room!, "agent-ada", {
      id, text, mentions: [], everyone: false, files: [],
      app: { connector: "agent-ada", name: "Ada's agent", requester: "ada", personalFace: firstFace("agent-ada") },
    }, id);
    await setup.chat.projectSent(as("ada"), convRow, sent);
    return sent.at;
  };
  const agentAt1 = await postAgent("agent-msg-1", "Agent message 1");
  const agentAt2 = await postAgent("agent-msg-2", "Agent message 2");
  await postAgent("agent-msg-3", "Agent message 3");

  clock = agentAt1 + 1000;
  const agentCtx: ExecutionContext = {
    ...as("ada"),
    actor: { ...as("ada").actor, agent: { id: "agent-ada", name: "Ada's agent" } },
  };
  const agentRecall = await setup.chat.removeMessage(agentCtx, { conversation: room.id, message: "agent-msg-1" });
  assert.deepEqual(agentRecall, { conversation: room.id, message: "agent-msg-1", removed: true, mode: "recall" });
  assert.equal(agentRecall.recalledText, undefined);

  clock = agentAt2 + 10 * 60_000; // past window
  // Agent caller past window -> recall_window_passed (does NOT fall back to space manager!).
  const agentLateErr = await refusal(setup.chat.removeMessage(agentCtx, { conversation: room.id, message: "agent-msg-2" }));
  assert.equal(agentLateErr.code, "precondition_failed");
  assert.deepEqual(agentLateErr.toBody().detail, { reason: "recall_window_passed", windowMinutes: 5 });
  // Requester undo past window on agent post -> recall_window_passed (does NOT fall back to admin!).
  const undoAgentErr = await refusal(setup.call("chat.message.remove", { conversation: room.id, message: "agent-msg-2" }, undoCtx));
  assert.equal(undoAgentErr.code, "precondition_failed");
  assert.deepEqual(undoAgentErr.toBody().detail, { reason: "recall_window_passed", windowMinutes: 5 });
  // Org admin moderating agent post directly -> succeeds with by: "administrator", kind: "remove".
  const adminMod = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: "agent-msg-3" }, as("ada"));
  assert.deepEqual(adminMod, { conversation: room.id, message: "agent-msg-3", removed: true, mode: "remove" });
  assert.deepEqual((await setup.call<ChatMessage>("chat.message.get", { conversation: room.id, message: "agent-msg-3" }, as("ada"))).removed,
    { at: clock, by: "administrator", kind: "remove", mode: "recall" });
});

test("CHAT-115: inbound bridged removals map Feishu/Lark/DingTalk/WeCom to recall in recall mode and Slack to remove", async () => {
  const clock = 1_700_000_000_000;
  const address = { installation: "inst-1", conversation: "oc_group1" };
  const fakeTargets: ChatTargets = {
    privateChannel: async (_ctx, _target, _route, _auth, post) => ({
      ...address,
      ...(post?.speaker !== undefined ? { name: "Wei", text: post.text } : {}),
    }),
    mine: async () => [],
    conversations: async () => [],
    people: async () => [],
    get: async () => [],
    send: async () => [],
  };
  const setup = chatFor(homeserver.url, { "chat.messageTakeBack": "recall" }, { now: () => clock, targets: fakeTargets });
  const room = await space(setup, ["grace"]);
  const ruleId = "a".repeat(64);
  await setup.repository.putForwardingRule({
    workspace: "acme", position: 0, activeSince: clock - 10_000, incoming: address, routingVersion: "rv-1", version: 1,
    sourceName: room.name,
    destinations: [{ recipient: { kind: "target", id: "target-1" }, name: "Feishu · Ops" }],
    rule: {
      id: ruleId, state: "active", direction: "two-way", createdBy: "ada", createdAt: clock - 10_000, changedAt: clock - 10_000,
      source: { conversation: room.id },
      recipients: [{ kind: "target", id: "target-1" }],
      fields: ["text"],
    },
  });
  const forward = chatForwarding({ chat: setup.chat, settings: setup.settings, registry: setup.registry, documents: setup.drive.documents, targets: () => fakeTargets, origin: "https://workspace.example.test" });
  const inbox = privateChannelInbox(setup.chat, forward, setup.provider, async () => true, setup.settings);

  // Feishu inbound remove in recall mode -> removedKind: "recall".
  const feishuMsgId = await inbox.receive("acme", address, { rule: ruleId, version: 1, installationRevision: 1, platform: "feishu", platformName: "Feishu" }, {
    installation: address.installation, conversation: address.conversation,
    message: "om_f1", speaker: { platform: "feishu", workspace: "tenant-1", user: "ou_1" }, sentAt: clock, text: "Hello from Feishu",
  });
  assert.ok(feishuMsgId);
  await inbox.receive("acme", address, { rule: ruleId, version: 1, installationRevision: 1, platform: "feishu", platformName: "Feishu" }, {
    installation: address.installation, conversation: address.conversation,
    message: "om_f1", sentAt: clock + 1000, text: "", change: "remove", sequence: 2,
  }, feishuMsgId);
  const feishuStored = await setup.repository.message("acme", feishuMsgId);
  assert.equal(feishuStored?.removedKind, "recall");
  assert.equal(feishuStored?.removedMode, "recall");

  // Slack inbound remove in recall mode -> removedKind: "remove", removedMode: "recall".
  const slackMsgId = await inbox.receive("acme", address, { rule: ruleId, version: 1, installationRevision: 1, platform: "slack", platformName: "Slack" }, {
    installation: address.installation, conversation: address.conversation,
    message: "1700000000.000100", speaker: { platform: "slack", workspace: "T1", user: "U1" }, sentAt: clock, text: "Hello from Slack",
  });
  assert.ok(slackMsgId);
  await inbox.receive("acme", address, { rule: ruleId, version: 1, installationRevision: 1, platform: "slack", platformName: "Slack" }, {
    installation: address.installation, conversation: address.conversation,
    message: "1700000000.000100", sentAt: clock + 1000, text: "", change: "remove", sequence: 2,
  }, slackMsgId);
  const slackStored = await setup.repository.message("acme", slackMsgId);
  assert.equal(slackStored?.removedKind, "remove");
  assert.equal(slackStored?.removedMode, "recall");
});

test("CHAT-115: outbound bridged recall surfaces non-fatal bridgeWarnings and avoids duplicate DELETE on async event", async () => {
  let clock = 1_700_000_000_000;
  const address = { installation: "inst-feishu", conversation: "oc_paired" };
  let reviseCalls = 0;
  let reviseMode: "refuse" | "succeed" | "transient" = "refuse";
  const fakeTargets: ChatTargets = {
    pairedParent: async () => "om_remote_1",
    revisePrivate: async () => {
      reviseCalls++;
      if (reviseMode === "refuse") return { sent: false, platform: "feishu", platformName: "Feishu", reason: "recall time limit exceeded" };
      if (reviseMode === "transient") throw new WorkspaceError("unavailable", "temporary network blip");
      return { sent: true, platform: "feishu", platformName: "Feishu" };
    },
    get: async () => [{
      id: "target-feishu", platform: "feishu", connection: "app", kind: "conversation", routingVersion: "rv-1",
      display: { platform: "Feishu", conversation: "Ops" },
      can: { post: true, threadReply: true, edit: true, mentions: true, ordinaryMessages: false, directMessages: false, files: false },
    }],
    mine: async () => [],
    conversations: async () => [],
    people: async () => [],
    send: async () => [],
  };
  const setup = chatFor(homeserver.url, { "chat.messageTakeBack": "recall" }, { now: () => clock, targets: fakeTargets });
  const room = await space(setup, ["grace"]);
  const ruleId = "b".repeat(64);
  await setup.repository.putForwardingRule({
    workspace: "acme", position: 0, activeSince: clock - 10_000, incoming: address, routingVersion: "rv-1", version: 1,
    sourceName: room.name,
    destinations: [{ recipient: { kind: "target", id: "target-feishu" }, name: "Feishu · Ops" }],
    rule: {
      id: ruleId, state: "active", direction: "two-way", createdBy: "ada", createdAt: clock - 10_000, changedAt: clock - 10_000,
      source: { conversation: room.id },
      recipients: [{ kind: "target", id: "target-feishu" }],
      fields: ["text"],
    },
  });

  // 1. Platform refuses recall -> local recall stands, bridgeWarnings returned, async revised() does NOT send duplicate DELETE.
  const msg1 = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Bridged message 1" }, as("ada"));
  clock += 1000;
  const res1 = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: msg1.id }, as("ada"));
  assert.equal(res1.removed, true);
  assert.equal(res1.mode, "recall");
  assert.deepEqual(res1.bridgeWarnings, [{
    platform: "feishu",
    platformName: "Feishu",
    reason: "recall time limit exceeded",
    message: "Recalled here; Feishu did not accept the recall: recall time limit exceeded",
  }]);
  assert.equal(reviseCalls, 1);
  // Async event handler fires later: must NOT duplicate DELETE.
  await setup.deliveries.revised("acme", room.id, msg1.id);
  assert.equal(reviseCalls, 1);

  // 2. Transient error during revisedNow does NOT fail recall, and async revised() retries.
  reviseMode = "transient";
  const msg2 = await setup.call<ChatMessage>("chat.message.send", { conversation: room.id, text: "Bridged message 2" }, as("ada"));
  clock += 1000;
  const res2 = await setup.call<RemoveMessageResult>("chat.message.remove", { conversation: room.id, message: msg2.id }, as("ada"));
  assert.equal(res2.removed, true);
  assert.equal(res2.bridgeWarnings, undefined);
  assert.equal(reviseCalls, 2);
  // Now platform recovers -> async revised() retries and succeeds once, then deduplicates.
  reviseMode = "succeed";
  await setup.deliveries.revised("acme", room.id, msg2.id);
  assert.equal(reviseCalls, 3);
  await setup.deliveries.revised("acme", room.id, msg2.id);
  assert.equal(reviseCalls, 3);
});
