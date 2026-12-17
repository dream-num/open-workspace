import { outsideAudience } from "./forward-policy.ts";
import { createHash } from "node:crypto";
import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import type { ChatMessage, ForwardFile, ForwardInput, ForwardPreview, ForwardRefusal, ForwardReceipt, ForwardSend } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { peopleCapabilities, type DirectoryEntry } from "@open-workspace/core/people";
import { targetName, type ChatTarget, type RecipientRef, type RuleField } from "@open-workspace/core/recipient";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ChatForwardFile, ChatForwardReview, ChatTargets, ChatTargetUse } from "@open-workspace/server-core/chat-targets";
import type { Events } from "@open-workspace/server-core/events";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import { originalForwardReceipts } from "./forward-origins.ts";
import type { ForwardDelivery, ForwardOrigin } from "./repository.ts";
import { callerOf, type Documents, type EditorSnapshots } from "@open-workspace/server-core/documents";
import { directKey, selfKey } from "./rules.ts";
import type { Chat } from "./service.ts";
import type { ChatSettings } from "./settings.ts";

interface Destination {
  /** An address the forwarding service resolved, not a label or recipient alias. */
  key: string;
  ref: RecipientRef;
  name: string;
  conversationId?: string;
  members: string[];
  target?: ChatTarget;
  routingVersion?: string;
  refusal?: ForwardRefusal;
}
export interface ForwardDeps {
  chat: Chat;
  settings: ChatSettings;
  registry?: CapabilityRegistry;
  documents?: Documents;
  targets(): ChatTargets | undefined;
  editorSnapshots?(): EditorSnapshots | undefined;
  origin?: string;
  openFile?(key: string): Promise<AsyncIterable<Uint8Array>>;
  audit?: AuditRepository;
  events?: Pick<Events, "publish">;
  copyAllowed?(workspace: string, target: string, size: number): Promise<boolean>;
}
export interface ForwardCopy { file: string; sha256: string; size: number }
interface CopySource {
  pin: ForwardCopy;
  name: string;
  available: boolean;
  open?: ChatForwardFile["open"];
}
type PreviewRecipient = ForwardPreview["destinations"][number];

export function chatForwarding(deps: ForwardDeps) {
  const { chat, documents, registry } = deps;

  /** The source's policy applies again when queued outside work reaches its connection. */
  async function outsideRefusal(workspace: string, conversation: string, target: string) {
    return (await outsideAudience(chat, deps.settings, workspace, conversation))(target);
  }

  async function resolve(context: ExecutionContext, ref: RecipientRef, use: ChatTargetUse, encrypted: boolean): Promise<Destination> {
    const me = context.actor.id;
    const own = { key: selfKey(me), ref: { kind: "me" } as const, name: context.actor.name, members: [me] };
    const blocked = (refusal: ForwardRefusal): Destination => ({ key: JSON.stringify(ref), ref, name: "Unavailable", members: [], refusal });
    if (ref.kind === "me" && !ref.target || ref.kind === "member" && ref.id === me) return own;
    if (ref.kind === "member") {
      const direct = await chat.repository.direct(context.workspace, directKey(me, ref.id));
      if (!direct || direct.deletedAt) {
        if (!registry?.definitions().some(cap => cap.id === peopleCapabilities.get.id)) return blocked("unavailable");
        // A directory lookup is already a read; a flow preview applies only to the enclosing send.
        const { preview: _preview, idempotencyKey: _key, ...reader } = context;
        const cards = await registry.execute(peopleCapabilities.get.id, { ids: [ref.id] }, reader) as { people: DirectoryEntry[] };
        if (!cards.people.some(person => person.kind === "person" && person.id === ref.id)) return blocked("unavailable");
        const rules = await deps.settings.guests(context.workspace);
        const role = (await chat.rolesOf(context.workspace, [ref.id])).get(ref.id);
        if (!role || role === "guest" && !rules.allowed || context.role === "guest" && (!rules.directMessages || role === "guest")) return blocked("unavailable");
      } else {
        if (!(await chat.conversation(context, direct.id)).may.post.allowed) return blocked("unavailable");
      }
      const person = (await chat.people(context.workspace, [ref.id])).get(ref.id);
      return { key: directKey(me, ref.id), ref, name: person?.name ?? ref.id, ...(direct && !direct.deletedAt ? { conversationId: direct.id } : {}), members: [me, ref.id] };
    }
    if (ref.kind === "conversation") {
      const view = await chat.conversation(context, ref.id);
      if (!view.may.post.allowed || view.kind === "ephemeral") return blocked("unavailable");
      if (view.kind === "self") return own;
      if (view.kind === "direct") {
        const other = view.people.find(person => person.id !== me);
        if (!other) return blocked("unavailable");
        return { key: directKey(me, other.id), ref: { kind: "member", id: other.id }, name: other.name, conversationId: view.id, members: [me, other.id] };
      }
      const members = await chat.repository.activeMemberIds(context.workspace, ref.id);
      return { key: `room:${ref.id}`, ref, name: view.name || view.people.map(person => person.name).join(", "), conversationId: ref.id, members };
    }
    if (context.role === "guest") return blocked("guest");
    const targets = deps.targets();
    if (!targets) return blocked("unavailable");
    const id = ref.kind === "me" ? ref.target! : ref.id;
    const found = ref.kind === "me" ? (await targets.mine(context, use)).find(target => target.id === id && target.can.directMessages)
      : (await targets.get(context, [id], use)).find(entry => entry.id === id);
    if (!found || (ref.kind === "outsidePerson" && !("target" in found)) || (ref.kind === "target" && "target" in found)) return blocked("unavailable");
    const target = "target" in found ? found.target : found;
    const policy = use.from && await outsideRefusal(context.workspace, use.from, target.id);
    return { key: `outside:${target.id}`, ref, ...("routingVersion" in found && typeof found.routingVersion === "string" && { routingVersion: found.routingVersion }), name: "target" in found ? found.name : targetName(target.display), target, members: [],
      ...(encrypted ? { refusal: "encrypted" } : policy ? { refusal: "policy" } : {}) };
  }

  async function copySource(context: ExecutionContext, id: string, name: string, includeContent: boolean): Promise<CopySource | undefined> {
    const caller = callerOf(context);
    if (!documents || !await documents.allowed(caller, id, "export")) return undefined;
    const bytes = await documents.bytes?.(caller, id);
    if (bytes) {
      if (bytes.size === undefined || !bytes.sha256 || !/^[0-9a-f]{64}$/.test(bytes.sha256)) return undefined;
      const read = deps.openFile;
      return { pin: { file: id, size: bytes.size, sha256: bytes.sha256 }, name, available: Boolean(read),
        ...(includeContent && read && { open: () => read(bytes.key) }) };
    }
    const download = await deps.editorSnapshots?.()?.download?.(caller, id);
    if (!download) return undefined;
    const pin = { file: id, size: download.content.byteLength, sha256: createHash("sha256").update(download.content).digest("hex") };
    // Retain the bytes only for an active dispatch. The durable task holds the reviewed fingerprint alone.
    return { pin, name: download.name, available: true,
      ...(includeContent && { open: async () => (async function* () { yield download.content; })() }) };
  }

  async function attachments(context: ExecutionContext, message: ChatMessage, destination: Destination, copies: string[], pins: ForwardCopy[],
    prepare: (id: string, name: string) => Promise<CopySource | undefined>) {
    const files: ForwardFile[] = [];
    if (copies.some(id => !message.files.some(file => file.id === id))) return { files, refusal: "copyUnavailable" as const };
    const roles = await chat.rolesOf(context.workspace, destination.members);
    const seenIds = new Set<string>();
    const checkMembers = async (fileId: string) => {
      if (destination.target || !documents) return { allCanOpen: false, cannotOpen: 0 };
      let cannotOpen = 0;
      for (const member of destination.members) {
        const role = roles.get(member);
        if (!role) { cannotOpen++; continue; }
        const reader: ExecutionContext = { workspace: context.workspace, actor: { id: member, name: member, kind: "person" }, role,
          scopes: ["read"], channel: "page", requestId: context.requestId };
        if (!await documents.allowed(callerOf(reader), fileId, "read")) cannotOpen++;
      }
      return { allCanOpen: cannotOpen === 0, cannotOpen };
    };
    for (const file of message.files) {
      seenIds.add(file.id);
      if (file.state !== "ok" || !file.name) return { files, refusal: "unavailable" as const };
      const copy = copies.includes(file.id);
      if (copy) {
        if (!destination.target?.can.files) return { files, refusal: "copyUnsupported" as const };
        const target = destination.target.id;
        if (!await deps.copyAllowed?.(context.workspace, target, 0)) return { files, refusal: "copyPolicy" as const };
        const source = await prepare(file.id, file.name);
        if (!source) return { files, refusal: "copyUnavailable" as const };
        if (!await deps.copyAllowed?.(context.workspace, target, source.pin.size)) return { files, refusal: "copyPolicy" as const };
        pins.push(source.pin);
        files.push({ id: file.id, name: source.name, mode: "copy", allCanOpen: true });
        continue;
      }
      if (destination.target && !deps.origin) return { files, refusal: "unavailable" as const };
      const path = `/#${documentRoute(file.id)}`;
      const url = deps.origin ? new URL(path, deps.origin).href : path;
      const { allCanOpen, cannotOpen } = await checkMembers(file.id);
      files.push({
        id: file.id,
        name: file.name,
        mode: "link",
        url,
        allCanOpen,
        ...(cannotOpen > 0 ? { cannotOpen } : {}),
        ...(cannotOpen > 0 && file.canShare ? { canShare: true } : {}),
      });
    }
    // Check per-recipient access for Drive/Office file links pasted in message text (CHAT-137).
    for (const card of message.links ?? []) {
      if (card.state !== "ok" || (card.ref.type !== "drive.file" && card.ref.type !== "office.link") || seenIds.has(card.ref.id)) continue;
      seenIds.add(card.ref.id);
      const path = `/#${documentRoute(card.ref.id)}`;
      const url = card.url ?? (deps.origin ? new URL(path, deps.origin).href : path);
      const { allCanOpen, cannotOpen } = await checkMembers(card.ref.id);
      files.push({
        id: card.ref.id,
        name: card.name,
        mode: "link",
        url,
        allCanOpen,
        fromLink: true,
        ...(cannotOpen > 0 ? { cannotOpen } : {}),
        ...(cannotOpen > 0 && card.reader.canShare ? { canShare: true } : {}),
      });
    }
    return { files };
  }

  function textFits(place: Destination, text: string) {
    return place.target ? (deps.targets()?.fits?.(place.target, text) ?? true) : text.length <= MESSAGE_LIMIT;
  }
  async function plan(context: ExecutionContext, input: ForwardInput, includeContent = false, purpose: "rule" | "forward" = "forward", pairedFields?: RuleField[]) {
    const sources = new Map<string, CopySource | undefined>();
    async function prepare(id: string, name: string) {
      if (!sources.has(id)) sources.set(id, await copySource(context, id, name, includeContent));
      return sources.get(id);
    }
    const { conversation } = await chat.within(context, input.conversation);
    if (conversation.kind === "ephemeral") {
      throw new WorkspaceError("forbidden", "Messages from an ephemeral conversation cannot be forwarded.");
    }
    const source = await chat.message(context, { conversation: conversation.id, message: input.message });
    if (source.removed || source.unavailable || source.notice) throw new WorkspaceError("not_found", "That message is no longer available for forwarding.");
    const use: ChatTargetUse = { purpose, from: conversation.id, message: source.id };
    const destinations: { place: Destination; copies: string[]; pins: ForwardCopy[]; shown: PreviewRecipient }[] = [];
    for (const selection of input.recipients) {
      let place: Destination;
      try {
        place = await resolve(context, selection.recipient, use, Boolean(conversation.encrypted));
      } catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden"].includes(error.code)) throw error;
        place = { key: JSON.stringify(selection.recipient), ref: selection.recipient, name: "Unavailable", members: [], refusal: "unavailable" };
      }
      const platform = (source.sender.kind === "app" && source.sender.platform) || source.forwarded?.platform;
      if (platform && place.target && place.target.platform !== platform) place.refusal = "platform";
      const copies = [...new Set(selection.copies ?? [])].sort();
      const previous = destinations.find(entry => entry.place.key === place.key);
      if (previous) {
        if (JSON.stringify(previous.copies) !== JSON.stringify(copies)) throw new WorkspaceError("invalid_input", "Choose the same file copies for aliases of the same recipient.");
        continue;
      }
      const pins: ForwardCopy[] = [];
      const textOnly = pairedFields !== undefined && !pairedFields.includes("files");
      const { files, refusal } = place.refusal || textOnly ? { files: [], refusal: place.refusal } : await attachments(context, source, place, copies, pins, prepare);
      const originalAuthor = source.forwarded?.authorName ?? source.sender.name;
      const quoted = platform && place.target ? originalAuthor + "\n" + source.text : source.text;
      // Bridged platforms receive bare link URLs, never resolved titles (CHAT-130); pasted links stay in `quoted`.
      const appendedLinks = files
        .filter((file) => file.mode === "link" && !file.fromLink)
        .map((file) => (place.target ? (file.url ?? "") : `${file.name}: ${file.url}`))
        .filter(Boolean);
      let text = refusal ? "" : [input.note, quoted, ...appendedLinks].filter(Boolean).join("\n\n");
      if (pairedFields && place.target && !refusal && !files.length && deps.origin && !textFits(place, text)) {
        const original = new URL("/#" + conversationRoute(conversation.id, source.thread, source.id), deps.origin);
        text = deps.targets()?.shortenPaired?.(place.target, text, original.href) ?? text;
      }
      const blocked = refusal ?? (textFits(place, text) ? undefined : "textLimit");
      destinations.push({ place, copies, pins, shown: { recipient: place.ref, name: place.name, ...(place.conversationId ? { conversationId: place.conversationId } : {}), files, text: blocked ? "" : text,
        ...(platform && !place.target && !blocked && { originalAuthor }), ...(blocked ? { refusal: blocked } : {}) } });
    }
    function fingerprint(entries: typeof destinations) {
      const canonical = entries.map(({ place, copies, pins, shown }) => ({
        address: place.key, routingVersion: place.routingVersion, members: [...place.members].sort(), copies, pins, name: shown.name, originalAuthor: shown.originalAuthor, text: shown.text, files: shown.files, refusal: shown.refusal,
      })).sort((a, b) => a.address.localeCompare(b.address));
      return createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, conversation.id, source.id, source.edited, input.note, canonical])).digest("hex");
    }
    const preview = fingerprint(destinations);
    return { source, use, destinations, preview, conversation, fingerprint, sources };
  }

  async function send(context: ExecutionContext, input: ForwardSend): Promise<ForwardReceipt> {
    const { source, use, destinations, preview, conversation, fingerprint, sources } = await plan(context, input);
    if (preview !== input.preview) throw new WorkspaceError("conflict", "The message, files or recipients changed. Preview this forward again.");
    if (destinations.some(entry => entry.shown.refusal)) {
      throw new WorkspaceError("forbidden", "A selected recipient or file is unavailable. Review the preview before forwarding.");
    }
    if (Array.from(sources.values()).some(source => !source?.available)) throw new WorkspaceError("unsupported", "This connection cannot deliver a file copy.");
    const user = context.actor.id, workspace = context.workspace;
    const bound = await chat.repository.atomically(workspace, store => store.bindForward(workspace, user, input.operation, preview));
    if (bound !== preview) throw new WorkspaceError("conflict", "That operation was already used for a different forward.");
    let origin: ForwardOrigin;
    if (source.forwarded) {
      // The forwarder may read this copy even when its original link is hidden from them.
      const [receipt] = await originalForwardReceipts(chat.repository, workspace, [source.id]);
      if (!receipt) throw new WorkspaceError("conflict", "The original forward is no longer available.");
      origin = receipt.origin;
    } else {
      const room = await chat.conversation(context, conversation.id);
      const platform = source.sender.kind === "app" && source.sender.platform;
      origin = { ...(platform && { platform }), conversation: room.id, message: source.id, conversationName: room.name || room.people.map(person => person.name).join(", "),
        authorName: source.sender.name, sentAt: source.sentAt };
    }
    const previous = await chat.repository.forwardDeliveries(workspace, user, input.operation);
    const deliveries: ForwardReceipt["deliveries"] = [];
    for (const selection of destinations) {
      const { place, shown, copies } = selection;
      let stored = previous.find(row => row.address === place.key);
      const marker = createHash("sha256").update(JSON.stringify([workspace, user, input.operation, place.key])).digest("hex");
      if (!stored || stored.message && !await chat.repository.message(workspace, stored.message)) {
        let delivered: ForwardDelivery;
        if (place.target) {
          const targets = deps.targets();
          if (!targets) throw new WorkspaceError("unavailable", "That chat platform is unavailable.");
          const review: ChatForwardReview = { conversation: conversation.id, message: source.id, recipient: place.ref, copies,
            ...(input.note !== undefined && { note: input.note }), fingerprint: fingerprint([selection]), operation: input.operation,
            files: shown.files.map(({ id, mode }) => ({ id, mode })) };
          const [queued] = await targets.send(context, [place.target.id], shown.text, { ...use, delivery: marker, review });
          if (!queued) throw new WorkspaceError("forbidden", "That target is no longer available.");
          delivered = { address: place.key, task: queued.task, origin };
        } else {
          let target: string;
          if (place.ref.kind === "me") target = (await chat.self(context)).id;
          else if (place.ref.kind === "member") target = (await chat.create(context, { kind: "direct", people: [place.ref.id] })).id;
          else if (place.ref.kind === "conversation") target = place.ref.id;
          else throw new WorkspaceError("invalid_input", "That recipient is not a Chat conversation.");
          const current = await plan(context, { conversation: conversation.id, message: source.id, note: input.note,
            recipients: [{ recipient: place.ref, copies }] });
          if (current.preview !== fingerprint([selection])) throw new WorkspaceError("conflict", "The source or audience changed before this recipient was sent the forward.");
          // Reserve provenance before the provider projects the message and wakes its live readers.
          delivered = { address: place.key, message: `fwd-${marker.slice(0, 60)}`, origin };
          await chat.repository.recordForward(workspace, user, input.operation, delivered);
          await chat.send(context, { conversation: target, text: shown.text, id: delivered.message }, place.members);
        }
        await chat.repository.recordForward(workspace, user, input.operation, delivered);
        stored = delivered;
      }
      const state = stored.message ? "sent" : "queued";
      const outcome = { recipient: place.ref, state, ...(stored.message ? { message: stored.message } : {}), ...(stored.task ? { task: stored.task } : {}) } as const;
      deliveries.push(outcome);
      await deps.events?.publish(context, "chat.message.forwarded", { message: source.id, state }, { id: `chat-forward:${marker}`, subject: user });
      if (deps.audit) await deps.audit.add({
        id: `chat-forward:${marker}`, workspace, at: Date.now(), actor: context.actor, channel: context.channel, capability: "chat.message.forward", outcome: "done",
        requestId: context.requestId, correlationId: context.correlationId, operationId: input.operation,
        operation: { parent: { workspace, type: "chat.conversation", id: conversation.id }, resource: { workspace, type: "chat.message", id: source.id },
          recipients: [place.key], ending: state, forwardedFiles: shown.files.map(file => ({ id: file.id, mode: file.mode })), ...(stored.task && { queued: stored.task }) },
      }, { ifAbsent: true });
    }
    noteAudit(context, { resource: { workspace, type: "chat.message", id: source.id }, recipients: destinations.map(entry => entry.place.key) });
    return { deliveries };
  }

  async function resolveDispatch(context: ExecutionContext, target: string, review: ChatForwardReview) {
    try {
      const current = await plan(context, { conversation: review.conversation, message: review.message, note: review.note, recipients: [{ recipient: review.recipient, copies: review.copies }] }, true);
      const [entry] = current.destinations;
      if (current.preview !== review.fingerprint || entry.place.target?.id !== target || entry.shown.refusal) return undefined;
      const files: ChatForwardFile[] = [];
      for (const pin of entry.pins) {
        const source = current.sources.get(pin.file);
        if (!source?.open) return undefined;
        files.push({ name: source.name, size: pin.size, sha256: pin.sha256, open: source.open });
      }
      return { text: entry.shown.text, files };
    } catch (error) {
      if (isWorkspaceError(error) && ["forbidden", "not_found", "precondition_failed"].includes(error.code)) return undefined;
      throw error;
    }
  }

  async function ruleMembers(context: ExecutionContext, input: { conversation: string; rule: string; target: string; after?: string }) {
    const { conversation, rule, target, after } = input;
    async function current() {
      const source = await chat.within(context, conversation);
      const row = await chat.repository.forwardingRule(context.workspace, rule);
      if (!row || row.removed || row.rule.source.conversation !== conversation ||
          !row.rule.recipients.some(recipient => recipient.kind === "target" && recipient.id === target)) {
        throw new WorkspaceError("not_found", "This forwarding destination is unavailable.");
      }
      if (source.conversation.encrypted || source.role === "guest" || await outsideRefusal(context.workspace, conversation, target)) return;
      return row.routingVersion;
    }
    const route = await current();
    if (!route) return {};
    const authorize = async () => {
      const decision = await registry?.check("chat.forwardrule.members", input, context);
      if (!decision || decision.refusal || await current() !== route) throw new WorkspaceError("forbidden", "This rule's destination members are no longer available.");
    };
    return await deps.targets()?.ruleMembers?.(context, target, route, after, authorize) ?? {};
  }

  return { plan, send, resolveDispatch, resolve, outsideRefusal, ruleMembers, targets: deps.targets, textFits, async preview(context: ExecutionContext, input: ForwardInput): Promise<ForwardPreview> {
    const resolved = await plan(context, input);
    return { preview: resolved.preview, destinations: resolved.destinations.map(entry => entry.shown) };
  } };
}
