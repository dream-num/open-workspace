import { can } from "@open-workspace/client-core/model";
import { sharingHere } from "@open-workspace/client-core/storage";
import type { MenuAction } from "@open-workspace/client-core/ui/menu";
import type { EditorContext } from "./session";

export function translateEntry(kind: string, label: string): MenuAction<EditorContext> {
  return {
    id: `tools.translate.${kind}`, label, phone: true,
    blocked: ({ file, server }) => !server || !sharingHere() ? "offline" : !can(file, "canDuplicate") && "access",
    run: async ({ app }) => app.openDialog((await import("./TranslateDialog")).TranslateDialog),
  };
}
