import type { ForwardRuleFlows } from "@open-workspace/server-core/forward-rule-flows";
import { forwardRuleChanged, forwardRuleMessage, type BridgeRecallWarning } from "@open-workspace/chat-contracts";
import { createHash } from "node:crypto";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { RuleStopReason } from "@open-workspace/core/recipient";
import { ruleActor, ruleActorId, type ChatForwardReview, type ChatTargets } from "@open-workspace/server-core/chat-targets";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Events } from "@open-workspace/server-core/events";
import type { chatForwarding } from "./forward.ts";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { forwardRuleVersion, forwardStopReasons, ruleOfFlow } from "./forward-rules.ts";
import type { ChatProvider } from "./provider.ts";
import { systemContext } from "./projection.ts";
import type { StoredForwardRule, StoredMessage } from "./repository.ts";
import type { Chat } from "./service.ts";

/** One persisted pending message per rule. Later room activity or a replay cannot overtake its terminal receipt. */
export function forwardRuleDeliveries(chat: Chat, forward: ReturnType<typeof chatForwarding>, provider: ChatProvider,
  targets: () => ChatTargets | undefined, events?: Pick<Events, "publish">, now = Date.now, notifications?: Pick<Notifications, "notify"> & { roles: NonNullable<Memberships["roles"]> }, flows?: () => ForwardRuleFlows | undefined, tasks?: Pick<Tasks, "get">) {
  const repo = chat.repository;
  const system = (row: StoredForwardRule): ExecutionContext => ({ ...systemContext(row.workspace), actor: ruleActor({ id: row.rule.id, name: "Automatic forwarding" }) });
  async function creator(row: StoredForwardRule): Promise<ExecutionContext | undefined> {
    const user = row.rule.createdBy, source = row.rule.source.conversation;
    const member = await repo.conversationMembership(row.workspace, source, user);
    const role = (await chat.rolesOf(row.workspace, [user])).get(user);
    if (!role || role === "guest" || !member || member.conversation.deletedAt || member.member.state !== "active" || member.member.role !== "manager") return;
    return { ...systemContext(row.workspace), role, actor: { id: user, name: user, kind: "person" }, scopes: ["read", "write"] };
  }
  async function stop(row: StoredForwardRule, why: RuleStopReason) {
    await repo.atomically(row.workspace, async store => {
      const live = await store.forwardingRule(row.workspace, row.rule.id);
      // A concurrent worker may have completed this position while delivery was waiting on the provider.
      if (!live || live.removed || live.version !== row.version || live.position !== row.position || live.rule.state !== "active") return;
      const at = now();
      live.rule.state = "stopped";
      live.rule.stopped = { why, reason: forwardStopReasons[why], at };
      live.rule.changedAt = at;
      live.version += 1;
      delete live.pending;
      await store.putForwardingRule(live);
      if (notifications) {
        const candidates = (await store.members(row.workspace, live.rule.source.conversation))
          .filter(member => member.state === "active" && member.role === "manager").map(member => member.user);
        const active = await notifications.roles(row.workspace, candidates);
        const managers = candidates.filter(user => active.has(user) && active.get(user) !== "guest");
        if (managers.length) await notifications.notify(system(live), {
          recipients: managers, app: "chat", category: "forwarding", key: `chat-forwardrule:${live.rule.id}:${forwardRuleVersion(live)}`,
          title: { id: "chat.ruleStopped.title" }, body: { id: `chat.ruleStopped.${why}` },
          link: `/#${conversationRoute(live.rule.source.conversation)}`, resource: { type: "chat.conversation", id: live.rule.source.conversation },
        });
      }
      await events?.publish(system(live), forwardRuleChanged, { conversation: live.rule.source.conversation, rule: live.rule.id, version: forwardRuleVersion(live), state: "stopped" },
        { id: `chat-forwardrule:${live.rule.id}:${forwardRuleVersion(live)}`, subject: live.rule.source.conversation });
    });
  }
  async function admission(row: StoredForwardRule) {
    const actor = await creator(row);
    if (!actor) return { why: "policy" as const };
    const ref = row.rule.recipients[0], source = row.rule.source.conversation;
    const room = await chat.within(actor, source);
    if (ref.kind === "target" || ref.kind === "outsidePerson") {
      if (room.conversation.encrypted) return { why: "encrypted" as const };
      const why = await forward.outsideRefusal(row.workspace, source, ref.id);
      if (why) return { why };
    }
    const place = await forward.resolve(actor, ref, { purpose: "rule", from: source }, Boolean(room.conversation.encrypted));
    if (place.refusal && ref.kind === "target") {
      const destination = targets();
      if (!destination) return { why: "connectionOff" as const };
      const why = await destination.ruleRefusal?.(system(row), ref.id, { purpose: "rule", from: source, rule: { id: row.rule.id, creator: row.rule.createdBy } });
      return { why: why ?? "targetRemoved" as const };
    }
    if (place.refusal || place.routingVersion !== row.routingVersion) return { why: "targetRemoved" as const };
    return { actor, place };
  }
  async function progress(row: StoredForwardRule, position: number) {
    await repo.atomically(row.workspace, async store => {
      const live = await store.forwardingRule(row.workspace, row.rule.id);
      if (!live || live.removed || live.version !== row.version || live.rule.state !== "active" || live.position !== row.position) return;
      if (live.pending && live.pending.position !== position) return;
      live.position = position;
      delete live.pending;
      await store.putForwardingRule(live);
      await events?.publish(system(live), "chat.forwardrule.progressed", { conversation: live.rule.source.conversation, rule: live.rule.id },
        { id: `chat-rule-progress:${live.rule.id}:${forwardRuleVersion(live)}:${position}`, subject: live.rule.source.conversation });
    });
  }
  async function verified(context: ExecutionContext, target: string, review: ChatForwardReview) {
    const stamp = review.rule;
    if (!stamp || context.actor.kind !== "system" || context.actor.id !== ruleActorId(stamp.id)) return;
    const row = await repo.forwardingRule(context.workspace, stamp.id);
    if (!row || row.removed || row.version !== stamp.version || row.rule.state !== "active" || row.pending?.message !== review.message ||
      row.pending.position !== stamp.position || row.rule.source.conversation !== review.conversation || row.rule.recipients[0].id !== target) return;
    return row;
  }
  async function plan(row: StoredForwardRule, actor: ExecutionContext, message: string) {
    return forward.plan(actor, { conversation: row.rule.source.conversation, message, recipients: [{ recipient: row.rule.recipients[0] }] }, false, "rule", row.incoming ? row.rule.fields : undefined);
  }
  async function allowsThreadParent(row: StoredForwardRule, message: StoredMessage) {
    if (!row.incoming || !message.thread) return true;
    const parent = await repo.message(row.workspace, message.thread);
    if (!parent || parent.conversation !== message.conversation || parent.removedAt || parent.thread || parent.notice) return false;
    if (parent.app?.requester && parent.sender.startsWith("rule:") && parent.sender !== "rule:" + row.rule.id) return false;
    if (parent.sentAt > row.activeSince) return true;
    return Boolean(await targets()?.pairedParent?.(row.workspace, row.incoming, row.rule.id, parent.id));
  }
  async function resolve(context: ExecutionContext, target: string, review: ChatForwardReview) {
    const row = await verified(context, target, review);
    if (!row) return;
    const allowed = await admission(row);
    if (!allowed.actor) { await stop(row, allowed.why); return; }
    const checked = await plan(row, allowed.actor, review.message);
    const entry = checked.destinations[0];
    if (entry.shown.refusal || entry.place.target?.id !== target || checked.preview !== review.fingerprint) return;
    if (!await verified(context, target, review)) return;
    if (!row.incoming) return { text: entry.shown.text };
    const message = await repo.message(row.workspace, review.message);
    if (!message || message.conversation !== review.conversation || message.removedAt || !row.routingVersion) return;
    const address = await targets()?.privateChannel?.(allowed.actor, target, row.routingVersion, async () => {
      if (!await verified(context, target, review) || !(await admission(row)).actor)
        throw new WorkspaceError("forbidden", "The paired channel no longer permits delivery.");
    });
    if (address?.installation !== row.incoming.installation || address.conversation !== row.incoming.conversation || (row.incoming.writeGrant && row.incoming.writeGrant !== address.writeGrant) ||
        !await allowsThreadParent(row, message)) return;
    return { text: entry.shown.text, pair: { ...row.incoming, ...(message.thread && { root: message.thread }) } };
  }
  const MAX_TRACKED_REMOVALS = 1000;
  const completedRemovals = new Set<string>();
  const inflightRemovals = new Map<string, Promise<BridgeRecallWarning | undefined>>();
  const markRemovalDone = (key: string) => {
    completedRemovals.add(key);
    if (completedRemovals.size > MAX_TRACKED_REMOVALS) {
      const oldest = completedRemovals.values().next().value;
      if (oldest !== undefined) completedRemovals.delete(oldest);
    }
  };
  /** Apply the current native state to this rule's accepted remote post. A replay addresses the same timestamp. */
  async function revise(row: StoredForwardRule, native: string, swallowTransient = false): Promise<BridgeRecallWarning | undefined> {
    const ref = row.rule.recipients[0], source = row.rule.source.conversation;
    if (row.rule.direction === "incoming" || !row.incoming || !row.routingVersion || ref.kind !== "target" || row.flow || row.removed || row.rule.state !== "active") return;
    const remote = targets();
    if (!remote?.revisePrivate || !await remote.pairedParent?.(row.workspace, row.incoming, row.rule.id, native)) return;
    async function current() {
      const live = await repo.forwardingRule(row.workspace, row.rule.id);
      if (!live || live.version !== row.version || live.removed || live.rule.state !== "active") return;
      const message = await repo.message(row.workspace, native);
      const at = message?.removedAt ?? message?.editedAt;
      if (!message || message.conversation !== source || message.app || message.notice || !at || at <= live.activeSince) return;
      const allowed = await admission(live);
      if (!allowed.actor) return;
      // The manager may send only from the history visible to them. A deletion carries no earlier text.
      if (message.removedAt) {
        await chat.message(allowed.actor, { conversation: source, message: native });
        return { actor: allowed.actor, at, key: "removed" };
      }
      if (!message.editEvent || !await allowsThreadParent(live, message)) return;
      const [destination] = (await plan(live, allowed.actor, native)).destinations;
      if (destination.shown.refusal || destination.place.target?.id !== ref.id) return;
      return { actor: allowed.actor, at, key: message.editEvent, text: destination.shown.text };
    }
    const execute = async (entry: NonNullable<Awaited<ReturnType<typeof current>>>, removalKey?: string): Promise<BridgeRecallWarning | undefined> => {
      try {
        const confirm = async () => {
          const fresh = await current();
          if (!fresh) throw new WorkspaceError("forbidden", "The native revision is no longer authorized.");
          if (fresh.key !== entry.key || fresh.text !== entry.text) throw new WorkspaceError("conflict", "A newer native revision is available.");
        };
        const outcome = await remote.revisePrivate!(entry.actor, ref.id, row.routingVersion!, row.incoming!, { rule: row.rule.id, native, event: entry.key, at: entry.at, text: entry.text }, confirm);
        if (outcome && !outcome.sent && outcome.reason) {
          if (removalKey) markRemovalDone(removalKey);
          return {
            platform: outcome.platform,
            platformName: outcome.platformName,
            reason: outcome.reason,
            message: `Recalled here; ${outcome.platformName} did not accept the recall: ${outcome.reason}`,
          };
        }
        // Concurrent deliveries can finish in the opposite order. Replay latest state after a changed in-flight write.
        await confirm();
        if (removalKey) markRemovalDone(removalKey);
      } catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden", "precondition_failed"].includes(error.code)) {
          if (swallowTransient) return;
          throw error;
        }
      }
    };
    let entry: Awaited<ReturnType<typeof current>>;
    try {
      entry = await current();
    } catch (error) {
      if (!isWorkspaceError(error) || !["not_found", "forbidden", "precondition_failed"].includes(error.code)) {
        if (swallowTransient) return;
        throw error;
      }
      return;
    }
    if (!entry) return;
    if (entry.key === "removed") {
      const removalKey = `${row.workspace}\u0000${row.rule.id}\u0000${native}`;
      if (completedRemovals.has(removalKey)) return;
      const inflight = inflightRemovals.get(removalKey);
      if (inflight) return inflight;
      const work = execute(entry, removalKey).finally(() => {
        if (inflightRemovals.get(removalKey) === work) inflightRemovals.delete(removalKey);
      });
      inflightRemovals.set(removalKey, work);
      return work;
    }
    return execute(entry);
  }
  async function revised(workspace: string, conversation: string, native: string) {
    let after = "";
    for (;;) {
      const rules = await repo.forwardingRules(workspace, conversation, after, 50);
      for (const row of rules) await revise(row, native);
      if (rules.length < 50) return;
      after = rules.at(-1)!.rule.id;
    }
  }
  async function revisedNow(workspace: string, conversation: string, native: string): Promise<BridgeRecallWarning[]> {
    const warnings: BridgeRecallWarning[] = [];
    let after = "";
    for (;;) {
      const rules = await repo.forwardingRules(workspace, conversation, after, 50);
      for (const row of rules) {
        const warning = await revise(row, native, true);
        if (warning) warnings.push(warning);
      }
      if (rules.length < 50) return warnings;
      after = rules.at(-1)!.rule.id;
    }
  }
  async function finished(context: ExecutionContext, target: string, review: ChatForwardReview, result: { sent: true } | { sent: false; why: string }) {
    const row = await verified(context, target, review);
    if (!row) return;
    if (result.sent) {
      // The edit event may have arrived while the original send still had no remote receipt.
      if (row.incoming) await revise(row, review.message);
      await progress(row, review.rule!.position);
    }
    else await stop(row, result.why === "removed" ? "targetRemoved" : result.why === "connection_off" ? "connectionOff" : result.why === "not_allowed" ? "policy" : "other");
  }
  async function send(row: StoredForwardRule, message: StoredMessage, actor: ExecutionContext) {
    const checked = await plan(row, actor, message.id);
    const entry = checked.destinations[0];
    if (entry.shown.refusal) { await stop(row, "policy"); return; }
    if (row.incoming && !row.rule.fields.includes("files") && !entry.shown.text.trim()) { await progress(row, message.position); return; }
    const marker = createHash("sha256").update(JSON.stringify([row.workspace, row.rule.id, row.version, message.position])).digest("hex");
    const place = entry.place, ref = row.rule.recipients[0], source = row.rule.source.conversation;
    const claim = await repo.atomically(row.workspace, async store => {
      const live = await store.forwardingRule(row.workspace, row.rule.id);
      if (!live || live.removed || live.version !== row.version || live.position !== row.position || live.rule.state !== "active") return false;
      if (live.pending) return live.pending.position === message.position;
      live.pending = { message: message.id, position: message.position };
      await store.putForwardingRule(live);
      return true;
    });
    if (!claim) return;
    if (place.target) {
      const destination = targets();
      if (!destination) { await stop(row, "connectionOff"); return; }
      const review: ChatForwardReview = { conversation: source, message: message.id, recipient: ref, copies: [], fingerprint: checked.preview, operation: marker,
        files: entry.shown.files.map(file => ({ id: file.id, mode: file.mode })), rule: { id: row.rule.id, version: row.version, position: message.position } };
      const [queued] = await destination.send(system(row), [place.target.id], entry.shown.text, { purpose: "rule", from: source, message: message.id,
        delivery: marker, review, rule: { id: row.rule.id, creator: row.rule.createdBy } });
      if (!queued) { await stop(row, "targetRemoved"); return; }
      await repo.atomically(row.workspace, async store => {
        const live = await store.forwardingRule(row.workspace, row.rule.id);
        if (!live || live.version !== row.version || live.pending?.position !== message.position || live.pending.task === queued.task) return;
        live.pending.task = queued.task;
        await store.putForwardingRule(live);
      });
      return;
    }
    let roomId: string;
    if (place.ref.kind === "conversation") roomId = place.ref.id;
    else if (place.ref.kind === "member") roomId = (await chat.create(actor, { kind: "direct", people: [place.ref.id] })).id;
    else { await stop(row, "targetRemoved"); return; }
    const room = (await chat.within(actor, roomId)).conversation;
    if (!room.room) throw new WorkspaceError("unavailable", "The destination room is not ready.");
    const authorize = async () => {
      const allowed = await admission(row);
      if (!allowed.actor) { await stop(row, allowed.why); throw new WorkspaceError("forbidden", "The forwarding rule no longer permits delivery."); }
      const current = await plan(row, allowed.actor, message.id);
      if (current.preview !== checked.preview) throw new WorkspaceError("forbidden", "The approved message or audience changed.");
      const live = await repo.forwardingRule(row.workspace, row.rule.id);
      if (!live || live.version !== row.version || live.pending?.position !== message.position || live.removed) {
        throw new WorkspaceError("forbidden", "The forwarding rule is no longer active for this message.");
      }
    };
    const sender = system(row);
    const delivered = await provider.send(row.workspace, room.room, sender.actor.id, { id: `rule-${marker}`, text: entry.shown.text, mentions: [], everyone: false, files: [],
      app: { connector: sender.actor.id, name: sender.actor.name, requester: row.rule.createdBy } }, `rule-${marker}`, authorize);
    await chat.projectSent(sender, room, delivered);
    await progress(row, message.position);
  }
  async function offerToFlow(row: StoredForwardRule, message: StoredMessage) {
    const flow = row.flow!;
    const event = createHash("sha256").update(JSON.stringify([row.workspace, flow, message.position])).digest("hex");
    await repo.atomically(row.workspace, async store => {
      const live = await store.forwardingRule(row.workspace, row.rule.id);
      if (!live || live.removed || live.version !== row.version || live.flow !== flow || live.position !== row.position || live.rule.state !== "active" || live.pending) return;
      if (!events) throw new WorkspaceError("not_configured", "The workspace event service is required by a forwarding flow.");
      live.pending = { message: message.id, position: message.position, flowEvent: event, sourceRevision: message.editEvent ?? message.eventId };
      await store.putForwardingRule(live);
      await events.publish({ ...system(live), correlationId: event }, forwardRuleMessage, { conversation: message.conversation, sender: message.sender,
        message: message.id, rule: live.rule.id, flow }, { id: event, subject: message.conversation });
    });
  }
  async function drive(row: StoredForwardRule) {
    if (row.rule.direction === "incoming" || row.removed || row.rule.state !== "active") return;
    try {
      const legacy = !row.flow || row.pending?.task ? await admission(row) : undefined;
      if (legacy && !legacy.actor) { await stop(row, legacy.why); return; }
      if (row.pending?.flowEvent && row.flow) {
        if (!await creator(row)) { await stop(row, "policy"); return; }
        const port = flows?.();
        if (!port) throw new WorkspaceError("unavailable", "The forwarding flow service is unavailable.");
        const status = await port.dispatch(row.workspace, row.flow, row.pending.flowEvent);
        if (status === "done") {
          // A Flow step may have finished by queueing a webhook. Release the next source position only after its actual transport result.
          const current = await repo.forwardingRule(row.workspace, row.rule.id);
          if (current?.pending?.flowEvent !== row.pending.flowEvent) return;
          for (const id of current.pending?.targets ?? []) {
            const receipt = await tasks?.get(id);
            if (!receipt || receipt.state === "failed" || receipt.state === "cancelled" || receipt.state === "done" && !(receipt.output as { sent?: boolean })?.sent) {
              await stop(row, "other"); return;
            }
            if (receipt.state !== "done") return;
          }
          await progress(row, row.pending.position);
        }
        if (status === "failed") await stop(row, "other");
        return;
      }
      if (row.pending?.task) return;
      const [message] = await repo.messagesAfter(row.workspace, row.position, 1, row.rule.source.conversation);
      if (row.pending && message?.id !== row.pending.message) {
        // Retention may remove the claimed message between persistence and queueing. Nothing from its successor is released under that claim.
        await progress(row, row.pending.position);
        return;
      }
      if (!message) return;
      if (message.notice || message.removedAt || message.id.startsWith("rule-flow-") || message.sentAt < row.activeSince || message.app?.requester && message.sender.startsWith("rule:")) {
        await progress(row, message.position); return;
      }
      if (!await allowsThreadParent(row, message)) { await progress(row, message.position); return; }
      if (row.flow && row.flowAfter !== undefined && message.position > row.flowAfter) {
        if (!await creator(row)) { await stop(row, "policy"); return; }
        await offerToFlow(row, message);
        return;
      }
      const allowed = legacy ?? await admission(row);
      if (!allowed.actor) { await stop(row, allowed.why); return; }
      await send(row, message, allowed.actor);
    } catch (error) {
      if (!isWorkspaceError(error) || !["not_found", "forbidden", "precondition_failed"].includes(error.code)) throw error;
      await stop(row, "policy");
    }
  }
  async function changed(workspace: string, conversation: string, rule?: string) {
    if (rule) {
      const row = await repo.forwardingRule(workspace, rule);
      if (row && row.rule.source.conversation === conversation) await drive(row);
      return;
    }
    let after = "";
    for (;;) {
      const rows = await repo.forwardingRules(workspace, conversation, after, 50);
      for (const row of rows) await drive(row);
      if (rows.length < 50) break;
      after = rows.at(-1)!.rule.id;
    }
  }
  async function flowEnded(workspace: string, flow: string, run: string) {
    const id = ruleOfFlow(flow);
    if (!id) return;
    const row = await repo.forwardingRule(workspace, id);
    if (row?.flow === flow && row.pending?.flowEvent === run) await drive(row);
  }
  async function flowAuthority(workspace: string, file: string, source?: string, event?: string, actor?: string) {
    const id = ruleOfFlow(file);
    if (!id) return;
    const row = await repo.forwardingRule(workspace, id);
    if (!source || !event || !row || row.removed || row.flow !== file || row.rule.state !== "active" ||
        row.rule.source.conversation !== source || row.pending?.flowEvent !== event || !await creator(row))
      throw new WorkspaceError("forbidden", "This rule no longer authorizes this flow message.");
    const active = await flows?.()?.active(workspace, file);
    if (!active || active.actor !== actor) throw new WorkspaceError("forbidden", "The Flow is off or is now running as another account.");
    const message = await repo.message(workspace, row.pending.message);
    if (!message || message.removedAt || message.conversation !== source || (message.editEvent ?? message.eventId) !== row.pending.sourceRevision)
      throw new WorkspaceError("forbidden", "The source message changed after the rule selected it.");
    return row;
  }
  async function trackTarget(workspace: string, file: string, event: string | undefined, task: string) {
    const id = ruleOfFlow(file);
    if (!id) return;
    await repo.atomically(workspace, async store => {
      const row = await store.forwardingRule(workspace, id);
      if (!event || row?.flow !== file || row.pending?.flowEvent !== event || row.removed || row.rule.state !== "active")
        throw new WorkspaceError("forbidden", "The rule changed before the outside message was queued.");
      const ids = row.pending.targets ??= [];
      if (!ids.includes(task)) { ids.push(task); await store.putForwardingRule(row); }
    });
  }
  return { changed, revised, revisedNow, flowEnded, flowAuthority, trackTarget, resolve, finished };
}
