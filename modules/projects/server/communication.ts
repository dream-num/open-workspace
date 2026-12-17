import { createHash } from "node:crypto";
import { anchorQuoteOf, isPinnedAnchor, type AnchorResolutionResult, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GoalBinding } from "@open-workspace/core/projects";
import { readForConfirmation, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { PreservedMaterial, ProjectMaterials } from "./material-repository.ts";

// The public binding and event contain a digest only. The selected text and its locator live together
// in the private material store, never in the event, title, archive manifest or search index.
export const COMMUNICATION = "projects.communication";
const missing = () => new WorkspaceError("not_found", "This communication is unavailable.");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export interface CommunicationSelection {
  pinned: PinnedAnchor & { revision: string };
  digest: string;
  payload: string;
  sourceOwner?: string;
  sourceDrive?: string;
}

interface Message {
  id: string; conversation: string; thread?: string; text: string; sentAt: number; edited?: number;
  sender?: { id: string };
  removed?: unknown; ephemeral?: unknown; expiresAt?: number; unavailable?: boolean;
}
interface Thread {
  threadId: string;
  place: { sheetId?: string };
  comments: { commentId: string; text: string; createdAt: number }[];
}

export function projectCommunication(options: {
  repository: ProjectMaterials;
  registry(): CapabilityRegistry | undefined;
  documents(): Documents | undefined;
}) {
  async function inspect(context: ExecutionContext, source: PinnedAnchor, linking: boolean, retention?: Pick<CommunicationSelection, "sourceOwner" | "sourceDrive">): Promise<PinnedAnchor & { revision: string }> {
    const registry = options.registry();
    const { anchor, resource: input } = source;
    const resource = { workspace: input.workspace, type: input.type, id: input.id };
    if (!registry || !context.scopes.includes("read") || resource.workspace !== context.workspace ||
        input.source || !isPinnedAnchor(source)) throw missing();
    const read = (id: string, input: object) => readForConfirmation(registry, id, input, context);
    const exact = anchorQuoteOf(anchor)?.exact;
    if (!exact) throw new WorkspaceError("invalid_input", "Select a passage with text.");
    // Discard quote prefix and suffix. They may contain private text outside the user's selection.
    const quote = { exact };
    if (resource.type === "chat.message" && anchor.kind === "message") {
      const message = await read("chat.message.get", { conversation: anchor.conversation, message: resource.id }) as Message;
      if (message.id !== resource.id || message.conversation !== anchor.conversation || message.thread !== anchor.thread ||
          message.removed || message.unavailable || message.ephemeral || message.expiresAt !== undefined) throw missing();
      if (retention) retention.sourceOwner = message.sender?.id;
      const revision = String(message.edited ?? message.sentAt);
      if (linking && (source.revision !== revision || message.text.trim() !== exact)) throw missing();
      return {
        resource, revision, anchor: { kind: "message", conversation: message.conversation,
          ...(message.thread ? { thread: message.thread } : {}), quote },
      };
    }
    if (resource.type === "mail.message" && anchor.kind === "mailPart") {
      const { mailboxId, messageId, mimePart, startOffset } = anchor;
      if (resource.id !== JSON.stringify([mailboxId, messageId])) throw missing();
      const resolved = await read("mail.anchor.resolve", {
        mailbox: mailboxId, message: messageId, mimePart, startOffset, resource, quote,
        ...(source.revision ? { revision: source.revision } : {}),
      }) as AnchorResolutionResult;
      if (resolved.status !== "exact" || resolved.matchedText !== exact || !resolved.resolvedRevision ||
          (source.revision && resolved.resolvedRevision !== source.revision)) throw missing();
      return {
        resource, revision: resolved.resolvedRevision,
        anchor: { kind: "mailPart", mailboxId, messageId, mimePart, startOffset, quote },
      };
    }
    if (resource.type === "drive.file" && anchor.kind === "comment") {
      const documents = options.documents();
      const caller = callerOf(context);
      const file = await documents?.find(caller, resource.id);
      if (!documents || !file || file.protected || !await documents.allowed(caller, resource.id, "read")) throw missing();
      if (retention) {
        const entry = await documents.entry(context.workspace, resource.id);
        if (!entry) throw missing();
        retention.sourceOwner = entry.owner;
        retention.sourceDrive = entry.sharedDriveId ?? entry.driveId;
      }
      const { subUnitId, threadId, commentId } = anchor;
      const result = await read("office.comment.list", { id: resource.id, threadId }) as { id: string; threads: Thread[] };
      const thread = result.threads.find(item => item.threadId === threadId);
      const comment = thread?.comments.find(item => item.commentId === commentId);
      if (result.id !== resource.id || !comment || (thread?.place.sheetId && thread.place.sheetId !== subUnitId)) throw missing();
      const text = comment.text.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f]/gu, " ").trim();
      if (linking && text !== exact) throw missing();
      return {
        resource, revision: hash(JSON.stringify([comment.createdAt, text])),
        anchor: { kind: "comment", subUnitId, threadId, commentId, quote },
      };
    }
    throw new WorkspaceError("invalid_input", "Select a message, email passage or file comment.");
  }

  async function prepare(context: ExecutionContext, source: PinnedAnchor): Promise<CommunicationSelection> {
    const retention = {};
    const pinned = await inspect(context, source, true, retention);
    const payload = JSON.stringify(pinned);
    return { ...retention, pinned, digest: hash(payload), payload };
  }

  async function preserve(binding: GoalBinding, value: CommunicationSelection) {
    await options.repository.insert({
      workspace: binding.resource.workspace, projectId: binding.projectId, bindingId: binding.id,
      sourceOwner: value.sourceOwner, sourceDrive: value.sourceDrive,
      fileId: binding.resource.id, revision: value.pinned.revision, digest: value.digest, payload: value.payload,
    });
  }

  async function saved(context: ExecutionContext, binding: GoalBinding, stored?: PreservedMaterial): Promise<PinnedAnchor | undefined> {
    const row = stored ?? await options.repository.find(context.workspace, binding.projectId, binding.id);
    if (!row || row.fileId !== binding.resource.id || row.digest !== row.fileId ||
        row.revision !== binding.pinnedRevision || hash(row.payload) !== row.digest) return;
    const pinned: unknown = JSON.parse(row.payload);
    if (!isPinnedAnchor(pinned) || pinned.resource.workspace !== context.workspace || pinned.revision !== row.revision) return;
    return pinned;
  }

  // Only the retention check needs these identifiers, even when the requester cannot read the source.
  async function retentionTarget(context: ExecutionContext, binding: GoalBinding) {
    const row = await options.repository.find(context.workspace, binding.projectId, binding.id);
    if (!row) return;
    const source = await saved(context, binding, row);
    if (!source) return;
    const { resource, anchor } = source;
    if (anchor.kind === "message") return { app: "chat" as const, resourceId: resource.id, containerId: anchor.conversation, userId: row.sourceOwner };
    if (anchor.kind === "mailPart") return { app: "mail" as const, resourceId: anchor.messageId, containerId: anchor.mailboxId };
    if (anchor.kind === "comment") return { app: "drive" as const, resourceId: resource.id, containerId: row.sourceDrive ?? undefined, userId: row.sourceOwner };
  }

  async function visible(context: ExecutionContext, binding: GoalBinding): Promise<PinnedAnchor | undefined> {
    const pinned = await saved(context, binding);
    if (!pinned) return;
    // Re-read the exact object with the current user's grants. Later edits must not rewrite the saved text.
    await inspect(context, pinned, false);
    return pinned;
  }
  return { prepare, preserve, visible, retentionTarget };
}
