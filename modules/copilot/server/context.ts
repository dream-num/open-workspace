import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { CONTEXT_MAX_BYTES, CONTEXT_PROTOCOL, FILE_RESOURCE, GENERAL_CONTEXT, type ContextEnvelope } from "@open-workspace/core/surface";
import type { ContextResource, ResolvedContext, RunTarget } from "@open-workspace/copilot-contracts";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";

/*
 * The page's description of what a person has open, checked (COP-02, COP-04). Who is asking comes from the session;
 * the envelope's organization must be theirs, and each resource it names is kept only if they may read it now, with
 * its name and the revision the server reads, not the page's. What an app's provider says of the selection is kept as
 * the page said it: it is data the model reads, never an instruction and never a permission.
 */

export interface ContextOptions {
  documents?: Documents;
  authorization?: Authorization;
  /** Whether a capability is offered to the caller's assistant now, for the content references that name one. */
  offered(capability: string, context: ExecutionContext): Promise<boolean>;
}

export function createContexts(options: ContextOptions) {
  const { documents, authorization } = options;

  async function reach(ref: ResourceRef, context: ExecutionContext): Promise<ContextResource | string> {
    if (ref.workspace !== context.workspace) return "It belongs to another organization than the one you work in.";
    if (ref.type === FILE_RESOURCE && documents) {
      const caller = callerOf(context);
      const file = await documents.find(caller, ref.id);
      const may = file && await documents.capabilities(caller, ref.id);
      if (!file || !may?.canRead) return "There is no such file, or you may not read it.";
      return { ref: { workspace: ref.workspace, type: ref.type, id: ref.id }, name: file.name, kind: file.kind, revision: contentRevision(file), ...(file.protected ? { protected: true } : {}), may: { read: true, edit: may.canEdit } };
    }
    if (!authorization) return `This workspace cannot check who may read a ${ref.type}.`;
    try {
      await authorization.check(context, ref, "read");
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const edit = await authorization.check(context, ref, "edit").then(() => true, () => false);
    return { ref: { workspace: ref.workspace, type: ref.type, id: ref.id }, may: { read: true, edit } };
  }

  async function resolve(envelope: ContextEnvelope, context: ExecutionContext): Promise<ResolvedContext> {
    if (envelope.schemaVersion !== CONTEXT_PROTOCOL) throw new WorkspaceError("unsupported", `This workspace reads context protocol ${CONTEXT_PROTOCOL}, not ${String(envelope.schemaVersion)}.`);
    if (Buffer.byteLength(JSON.stringify(envelope)) > CONTEXT_MAX_BYTES) {
      throw new WorkspaceError("invalid_input", `A context is at most ${CONTEXT_MAX_BYTES / 1024} KB: describe the selection and point at its content instead of copying it.`);
    }
    // Who asks is the session's; the page's word for the organization is only compared with it.
    if (envelope.workspaceId !== context.workspace) throw new WorkspaceError("forbidden", "The page described another organization than the one you work in.");
    const resources: ContextResource[] = [];
    const refused: ResolvedContext["refused"] = [];
    for (const ref of envelope.resources) {
      const found = await reach(ref, context);
      if (typeof found === "string") refused.push({ ref, reason: found });
      else resources.push(found);
    }
    const kept = (ref: ResourceRef) => resources.some((entry) => entry.ref.type === ref.type && entry.ref.id === ref.id && entry.ref.workspace === ref.workspace);
    const contentRefs = [];
    for (const entry of envelope.contentRefs ?? []) if (kept(entry.resource) && await options.offered(entry.capability, context)) contentRefs.push(entry);
    const described = envelope.providerId !== GENERAL_CONTEXT && (resources.length > 0 || envelope.resources.length === 0);
    const sight = described ? "content" : resources.length ? "file" : "page";
    const main = resources[0];
    const named = main?.name ? `"${main.name}"` : main ? `the ${main.ref.type} ${main.ref.id}` : undefined;
    const note = sight === "content"
      ? `The ${envelope.moduleId} app described what is open${named ? `, ${named},` : ""} and what is selected in it.`
      : sight === "file"
        ? `The ${envelope.moduleId} app gives no context of its own: Copilot knows that ${named} is open, and not what is selected or shown in it.`
        : `The ${envelope.moduleId} app gives no context of its own: Copilot knows which app and page are open, and nothing of what they show.`;
    const adminContext = described ? envelope.adminContext : undefined;
    return {
      contextId: envelope.contextId, moduleId: envelope.moduleId, surfaceId: envelope.surfaceId, providerId: envelope.providerId, sight, resources, refused,
      ...(described && envelope.selection !== undefined ? { selection: envelope.selection } : {}),
      ...(described && envelope.viewState !== undefined ? { viewState: envelope.viewState } : {}),
      ...(adminContext ? { adminContext } : {}),
      contentRefs, note,
    };
  }

  /**
   * The revision of a run's target now, as the caller may see it: `undefined` when it cannot be known, `null` when the
   * caller may no longer read it.
   */
  async function revisionOf(target: RunTarget, context: ExecutionContext): Promise<number | null | undefined> {
    if (target.resource.type !== FILE_RESOURCE || !documents) return undefined;
    const file = await documents.find(callerOf(context), target.resource.id);
    return file ? contentRevision(file) : null;
  }

  return { resolve, revisionOf };
}

export type Contexts = ReturnType<typeof createContexts>;
