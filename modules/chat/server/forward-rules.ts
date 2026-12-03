import type { ForwardRuleFlows } from "@open-workspace/server-core/forward-rule-flows";
import { forwardRuleChanged } from "@open-workspace/chat-contracts";
import { createHash, randomUUID } from "node:crypto";
import type { ForwardPreview, ForwardRuleView } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { RuleRecipient, RuleStopReason } from "@open-workspace/core/recipient";
import type { Events } from "@open-workspace/server-core/events";
import type { chatForwarding } from "./forward.ts";
import type { ChatRepository, StoredForwardRule } from "./repository.ts";
import type { Chat } from "./service.ts";

const absent = () => new WorkspaceError("not_found", "That forwarding rule is unavailable.");
const stale = () => new WorkspaceError("conflict", "That rule changed. Read its current settings again.");
const denied = () => new WorkspaceError("forbidden", "Only a current manager of this space may enable forwarding.");
const outside = (recipient: RuleRecipient) => recipient.kind === "target" || recipient.kind === "outsidePerson";
export const forwardRuleVersion = (row: Pick<StoredForwardRule, "version" | "flow">) => row.version + (row.flow ? 1 : 0);
export const ruleOfFlow = (file: string) => /^chat-rule-([a-f0-9]{64})-[a-f0-9-]{36}$/.exec(file)?.[1];
const publicView = ({ rule, version, sourceName, destinations, flow, incoming }: StoredForwardRule): ForwardRuleView => ({
  rule, version: forwardRuleVersion({ version, flow }), sourceName, destinations, ...(flow && { flow }), ...(incoming && { receivePrivateText: true }),
});

export const forwardStopReasons: Record<RuleStopReason, string> = {
  encrypted: "This conversation is encrypted.", guests: "The organization does not allow forwarding from a conversation with guests.",
  policy: "The current source, membership or destination policy does not permit forwarding.", targetRemoved: "The destination is no longer available to this rule.",
  connectionOff: "The destination connection is turned off.", other: "The destination did not confirm delivery. Review it before resuming this rule.",
};
export function chatForwardRules(chat: Chat, forward: ReturnType<typeof chatForwarding>, events?: Pick<Events, "publish">, now = Date.now,
  handover?: { flows(): ForwardRuleFlows | undefined; member(workspace: string, user: string): Promise<boolean> },
  consentSince?: (row: StoredForwardRule) => Promise<number | undefined>) {
  const repo = chat.repository;
  async function manager(store: ChatRepository, context: ExecutionContext, conversation: string) {
    const entry = await store.conversationMembership(context.workspace, conversation, context.actor.id);
    if (!entry || entry.conversation.deletedAt || entry.member.state !== "active") throw absent();
    if (context.role === "guest" || entry.conversation.kind !== "space" || entry.member.role !== "manager") throw denied();
    return entry.conversation;
  }
  async function place(context: ExecutionContext, conversation: string, recipient: RuleRecipient, encrypted: boolean) {
    if ((recipient.kind === "member" && recipient.id === context.actor.id) || (recipient.kind === "conversation" && recipient.id === conversation)) {
      throw new WorkspaceError("invalid_input", "Choose a fixed destination other than yourself or this source conversation.");
    }
    if (outside(recipient) && encrypted) throw new WorkspaceError("forbidden", forwardStopReasons.encrypted);
    const dest = await forward.resolve(context, recipient, { purpose: "rule", from: conversation }, encrypted);
    if (dest.refusal || dest.ref.kind === "me") throw new WorkspaceError("forbidden", "This destination cannot receive messages from this space.");
    return dest;
  }
  async function changed(context: ExecutionContext, row: StoredForwardRule) {
    await events?.publish(context, forwardRuleChanged, { conversation: row.rule.source.conversation, rule: row.rule.id, version: publicView(row).version,
      state: row.removed ? "removed" : row.rule.state }, { id: `chat-forwardrule:${row.rule.id}:${publicView(row).version}`, subject: row.rule.source.conversation });
  }
  async function list(context: ExecutionContext, source?: string, after = "", limit = 50, rule?: string, incomingOnly = false) {
    if (source) await chat.within(context, source);
    else if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only an organization administrator may supervise forwarding rules.");
    let rows: StoredForwardRule[];
    if (rule) {
      const found = await repo.forwardingRule(context.workspace, rule);
      rows = found && !found.removed && found.rule.source.conversation === source && found.rule.id > after ? [found] : [];
    } else {
      rows = await repo.forwardingRules(context.workspace, source, after, limit + 1);
    }
    const shown = rows.slice(0, limit);
    const next = rows.length > limit ? shown.at(-1)!.rule.id : undefined;
    if (incomingOnly) {
      const eligible = await Promise.all(shown.filter(row => row.incoming && row.rule.state === "active").map(async row => {
        const incomingSince = await consentSince?.(row);
        return incomingSince === undefined ? [] : [{ ...publicView(row), incomingSince }];
      }));
      return { rules: eligible.flat(), ...(next && { next }) };
    }
    const rules = await Promise.all(shown.map(async row => {
      const view = publicView(row);
      if (!source) return view;
      // An administrator supervising a private room sees its approved target name, never the membership of another room.
      const destinations = await Promise.all(view.destinations.map(async dest => {
        if (dest.recipient.kind === "member") return { ...dest, members: [dest.name] };
        if (dest.recipient.kind !== "conversation") return dest;
        try { return { ...dest, members: (await chat.members(context, dest.recipient.id)).map(member => member.name) }; }
        catch (error) { if (!isWorkspaceError(error) || !["not_found", "forbidden"].includes(error.code)) throw error; return dest; }
      }));
      return { ...view, destinations };
    }));
    return { rules, ...(next && { next }) };
  }
  async function preview(context: ExecutionContext, conversation: string, recipient: RuleRecipient, example: string, message?: string): Promise<ForwardPreview> {
    const room = await manager(repo, context, conversation);
    const destination = await place(context, conversation, recipient, Boolean(room.encrypted));
    if (message) {
      const plan = await forward.plan(context, { conversation, message, recipients: [{ recipient }] }, false, "rule");
      return { preview: plan.preview, destinations: plan.destinations.map(entry => entry.shown) };
    }
    const fits = forward.textFits(destination, example);
    return { preview: createHash("sha256").update(JSON.stringify([conversation, destination.key, example])).digest("hex"),
      destinations: [{ recipient, name: destination.name, text: fits ? example : "", files: [], ...(!fits && { refusal: "textLimit" as const }) }] };
  }
  async function create(context: ExecutionContext, conversation: string, recipient: RuleRecipient, operation: string, receivePrivateText = false, sendPairedText = false) {
    const original = await manager(repo, context, conversation);
    const id = createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, operation])).digest("hex");
    const existing = (row: StoredForwardRule) => {
      const destination = row.rule.recipients[0];
      if (row.removed || Boolean(row.incoming) !== receivePrivateText || Boolean(row.incoming?.writeGrant) !== sendPairedText || row.rule.source.conversation !== conversation || destination.kind !== recipient.kind || destination.id !== recipient.id) throw stale();
      return row;
    };
    const known = await repo.forwardingRule(context.workspace, id);
    if (known) return publicView(existing(known));
    const dest = await place(context, conversation, recipient, Boolean(original.encrypted));
    if (sendPairedText && (!receivePrivateText || !dest.target?.pairedWritesOnly || !dest.target.can.post)) throw new WorkspaceError("forbidden", "A verified private-channel route and explicit two-way consent are required.");
    const receiveOnly = dest.target?.can.post === false || Boolean(dest.target?.pairedWritesOnly && !sendPairedText);
    if (receiveOnly && !receivePrivateText) throw new WorkspaceError("invalid_input", "Choose to receive text from this read-only source.");
    const incoming = receivePrivateText && recipient.kind === "target" && dest.routingVersion
      ? await forward.targets()?.privateChannel?.(context, recipient.id, dest.routingVersion, async () => { await manager(repo, context, conversation); }) : undefined;
    if (sendPairedText && !incoming?.writeGrant) throw new WorkspaceError("forbidden", "The Bot sending route has not been verified.");
    if (incoming && !sendPairedText) delete incoming.writeGrant;
    if (receivePrivateText && !incoming) throw new WorkspaceError("forbidden", "Only an opted-in private channel can bring text into this space.");
    const row = await repo.atomically(context.workspace, async store => {
      const source = await manager(store, context, conversation);
      if (source.encrypted && outside(recipient)) throw new WorkspaceError("forbidden", forwardStopReasons.encrypted);
      const prior = await store.forwardingRule(context.workspace, id);
      if (prior) return existing(prior);
      if (incoming && await store.incomingRule(context.workspace, incoming)) throw new WorkspaceError("conflict", "That private channel is already paired to a rule.");
      const at = now();
      const made: StoredForwardRule = { ...(incoming && { incoming }), workspace: context.workspace, sourceName: source.name, version: 1,
        position: await store.nextPosition(context.workspace), activeSince: at, ...(dest.routingVersion && { routingVersion: dest.routingVersion }),
        rule: { id, source: { conversation }, recipients: [recipient], direction: receiveOnly ? "incoming" : sendPairedText ? "two-way" : "one-way", state: "active", fields: receiveOnly || sendPairedText ? ["text"] : ["text", "files"],
          createdBy: context.actor.id, createdAt: at, changedAt: at }, destinations: [{ recipient, name: dest.name }] };
      await store.putForwardingRule(made);
      await changed(context, made);
      return made;
    });
    return publicView(row);
  }
  async function update(context: ExecutionContext, id: string, version: number, action: "pause" | "resume" | "remove") {
    const before = await repo.forwardingRule(context.workspace, id);
    if (!before || before.removed) throw absent();
    const source = before.rule.source.conversation;
    // Admin may make an existing rule less permissive, even without access to the private conversation.
    const needsManager = action === "resume" || !administers(context.role);
    if (needsManager) await manager(repo, context, source);
    const recipient = before.rule.recipients[0];
    let resumed: Awaited<ReturnType<typeof place>> | undefined;
    if (action === "resume") {
      if (before.flow && !await handover?.flows()?.active(context.workspace, before.flow))
        throw new WorkspaceError("precondition_failed", "Open the linked Flow and turn it on before resuming this rule.");
      const room = await manager(repo, context, source);
      const author = before.rule.createdBy;
      const role = (await chat.rolesOf(context.workspace, [author])).get(author);
      if (!role || role === "guest") throw denied();
      const asAuthor = { ...context, role, actor: { kind: "person" as const, id: author, name: author } };
      await manager(repo, asAuthor, source);
      resumed = await place(asAuthor, source, recipient, Boolean(room.encrypted));
      if (before.incoming?.writeGrant) {
        const route = resumed.routingVersion && await forward.targets()?.privateChannel?.(asAuthor, recipient.id, resumed.routingVersion, async () => {
          await manager(repo, context, source); await manager(repo, asAuthor, source);
        });
        if (!route || route.writeGrant !== before.incoming.writeGrant) throw new WorkspaceError("precondition_failed", "This paired Bot route changed. Create a new rule after verifying its destination.");
      }
    }
    const row = await repo.atomically(context.workspace, async store => {
      const current = await store.forwardingRule(context.workspace, id);
      if (!current || current.removed) throw absent();
      if (action === "resume" && current.flow && !await handover?.flows()?.active(context.workspace, current.flow, true))
        throw new WorkspaceError("conflict", "The linked Flow is off.");
      if (needsManager) {
        const room = await manager(store, context, source);
        if (resumed && current.rule.createdBy !== context.actor.id) {
          const original = await store.member(context.workspace, source, current.rule.createdBy);
          if (original?.state !== "active" || original.role !== "manager") throw denied();
        }
        if (resumed && room.encrypted && outside(recipient)) throw new WorkspaceError("forbidden", forwardStopReasons.encrypted);
      }
      if (publicView(current).version !== version || (action === "resume" && current.rule.state === "active") || (action === "pause" && current.rule.state === "paused")) throw stale();
      const at = now();
      delete current.awaitingFlowEnable;
      current.version += 1;
      current.rule.changedAt = at;
      delete current.rule.paused;
      delete current.rule.stopped;
      delete current.pending;
      if (action === "remove") current.removed = true;
      else if (action === "pause") { current.rule.state = "paused"; current.rule.paused = { by: context.actor.id, at }; }
      else if (resumed) {
        current.rule.state = "active";
        current.position = await store.nextPosition(context.workspace);
        current.activeSince = at;
        current.routingVersion = resumed.routingVersion;
        current.destinations = [{ recipient, name: resumed.name }];
      }
      await store.putForwardingRule(current);
      await changed(context, current);
      return current;
    });
    return action === "remove" ? { rule: id } : publicView(row);
  }
  async function customize(context: ExecutionContext, id: string, version: number, enabledRevision?: number) {
    const port = handover?.flows();
    if (!port || !handover) throw new WorkspaceError("not_configured", "This workspace needs Flows and Drive to customize a forwarding rule.");
    const read = async (store: ChatRepository) => {
      const row = await store.forwardingRule(context.workspace, id);
      if (!row || row.removed) throw absent();
      if (row.incoming) throw new WorkspaceError("unsupported", "An incoming private-channel pairing cannot be moved into a Flow.");
      await manager(store, context, row.rule.source.conversation);
      if (!await handover.member(context.workspace, context.actor.id)) throw denied();
      return row;
    };
    const staged = await repo.atomically(context.workspace, read);
    if (staged.flow) return { flow: staged.flow };
    if (staged.version !== version) throw stale();
    const candidate = staged.candidate?.manager === context.actor.id && staged.candidate.version === version ? staged.candidate
      : { id: `chat-rule-${id}-${randomUUID()}`, manager: context.actor.id, version };
    const flow = candidate.id;
    // Only an admitted Flow creation can reserve the rule for its manager.
    const reserve = () => repo.atomically(context.workspace, async store => {
      const row = await read(store);
      if (row.flow === flow) return;
      if (row.flow) throw stale();
      if (row.version !== version) throw stale();
      const prior = row.candidate;
      if (prior && prior.version === version && prior.manager !== context.actor.id) {
        const member = await store.member(context.workspace, row.rule.source.conversation, prior.manager);
        if (member?.state === "active" && member.role === "manager" && await handover.member(context.workspace, prior.manager))
          throw new WorkspaceError("conflict", "Another manager is preparing the flow for this rule.");
      }
      if (prior?.id === flow) return;
      if (prior?.manager === context.actor.id && prior.version === version) throw stale();
      row.candidate = candidate;
      await store.putForwardingRule(row);
    });
    const prepared = await port.prepare(context, { rule: id, flow, conversation: staged.rule.source.conversation, recipient: staged.rule.recipients[0],
      name: `${staged.sourceName} → ${staged.destinations[0].name}`, enabled: staged.rule.state === "active", enabledRevision }, reserve);
    if (prepared === "needsActivation") return { flow, needsActivation: true };
    return repo.atomically(context.workspace, async store => {
      const live = await read(store);
      if (live.flow === flow) return { flow };
      if (live.version !== version || live.candidate?.id !== flow) throw stale();
      if (enabledRevision !== undefined) {
        const active = await port.active(context.workspace, flow, true);
        if (active?.revision !== enabledRevision || active.actor !== context.actor.id) throw stale();
      }
      live.flow = flow;
      if (live.rule.state !== "active") live.awaitingFlowEnable = true;
      live.flowAfter = await store.nextPosition(context.workspace);
      delete live.candidate;
      // Pending native or remote deliveries keep their signed version; readers see the handover as a new public revision.
      await store.putForwardingRule(live);
      await changed(context, live);
      return { flow };
    });
  }
  async function enabled(workspace: string, file: string, revision: number, user: string) {
    const id = ruleOfFlow(file);
    const port = handover?.flows();
    if (!id || !port || !handover) return;
    const row = await repo.forwardingRule(workspace, id);
    if (!row || row.removed || !(row.candidate?.id === file && row.candidate.manager === user || row.awaitingFlowEnable && row.flow === file)) return;
    const active = await port.active(workspace, file);
    if (active?.revision !== revision || active.actor !== user) return;
    const role = (await chat.rolesOf(workspace, [user])).get(user);
    if (!role || role === "guest") return;
    const actor: ExecutionContext = { workspace, actor: { id: user, name: user, kind: "person" }, role, scopes: ["read", "write"], channel: "automation", requestId: file };
    try {
      if (row.flow) await update(actor, id, forwardRuleVersion(row), "resume");
      else await customize(actor, id, row.version, revision);
    } catch (error) {
      if (!isWorkspaceError(error) || !["not_found", "forbidden", "conflict"].includes(error.code)) throw error;
    }
  }
  async function disabled(workspace: string, file: string, user: string) {
    const id = ruleOfFlow(file), port = handover?.flows();
    if (!id || !port) return;
    await repo.atomically(workspace, async store => {
      const row = await store.forwardingRule(workspace, id);
      if (!row || row.removed || row.flow !== file || row.rule.state !== "active" || await port.active(workspace, file, true)) return;
      row.rule.state = "paused";
      row.rule.changedAt = now();
      row.rule.paused = { by: user, at: row.rule.changedAt };
      row.version++;
      row.awaitingFlowEnable = true;
      delete row.pending;
      await store.putForwardingRule(row);
      await changed({ workspace, actor: { kind: "system", id: "automation", name: "Flows" }, scopes: [], channel: "automation", requestId: file }, row);
    });
  }
  return { list, preview, create, update, customize, enabled, disabled };
}
