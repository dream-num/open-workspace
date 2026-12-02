import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isContainer, isFolderItemEvent } from "@open-workspace/core/files";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";

export function watchedFolder(definition: FlowDocument) {
  const filter = definition.schedule?.on?.one?.with;
  if (!isFolderItemEvent(filter?.type)) return;
  const id = filter?.subject ?? (filter?.data as { folder?: unknown } | undefined)?.folder;
  return typeof id === "string" ? id : "";
}

export function folderSubscriptions(documents?: Pick<Documents, "find">) {
  const find = (context: ExecutionContext, id: string) => documents?.find(callerOf(context), id);
  return {
    async verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
      const id = watchedFolder(definition);
      if (id === undefined) return [];
      const folder = id && await find(context, id);
      return folder && isContainer(folder.kind) ? [] : [{ severity: "error", code: "folder_scope", pointer: "/schedule/on/one/with",
        message: "The flow runner cannot read this folder.", fix: "Select a folder or shared drive the runner can open." }];
    },
    async readable(context: ExecutionContext, event: EventEnvelope) {
      const data = event.data as { folder?: string; item?: string };
      if (event.module !== "files" || event.workspace !== context.workspace || !event.subject || data.folder !== event.subject || !data.item) return false;
      const [folder, item] = await Promise.all([find(context, event.subject), find(context, data.item)]);
      return Boolean(folder && isContainer(folder.kind) && item?.parentId === folder.id);
    },
  };
}
