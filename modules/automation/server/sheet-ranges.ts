import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import { sheetRectangle, sheetWatch } from "@open-workspace/automation-contracts/sheet-ranges";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";

interface RangeListing { sheets: { id: string }[]; names: { id: string; sheet: string | null }[] }
const denied = (error: unknown) => isWorkspaceError(error) && ["not_found", "forbidden", "unauthenticated", "not_enabled", "not_configured", "unsupported"].includes(error.code);

export function sheetSubscriptions(registry: Pick<CapabilityRegistry, "execute">) {
  async function list(context: ExecutionContext, file: string) {
    try { return await registry.execute("office.range.list", { id: file }, { ...context, idempotencyKey: undefined }) as RangeListing; }
    catch (error) {
      if (denied(error)) return;
      throw error;
    }
  }
  return {
    async verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
      const watch = sheetWatch(definition);
      if (!watch) return [];
      const finding = (message: string): FlowFinding[] => [{ severity: "error", code: "sheet_range", message, fix: "Choose an accessible spreadsheet, worksheet and range.", pointer: "/schedule/on/one/with" }];
      if (!watch.file || !watch.sheet || Boolean(watch.address) === Boolean(watch.name) || (watch.address && !sheetRectangle(watch.address)))
        return finding("Choose a worksheet and either an A1 range, physical columns, or a defined name.");
      const available = await list(context, watch.file);
      if (!available?.sheets.some(({ id }) => id === watch.sheet)) return finding("The flow runner cannot read this worksheet.");
      if (watch.name && !available.names.some((name) => name.id === watch.name && name.sheet === watch.sheet)) return finding("The defined name is unavailable on this worksheet.");
      return [];
    },
    async readable(context: ExecutionContext, event: EventEnvelope) {
      const data = event.data as { id?: string; file?: string; sheetId?: string };
      if (event.module !== "office" || !event.subject || context.workspace !== event.workspace) return false;
      if (event.type === "office.worktree.updated") {
        if (!data?.id || data.file !== event.subject) return false;
        try {
          const worktree = await registry.execute("office.worktree.get", { id: data.file, worktree: data.id }, context) as { id: string; file: string };
          return worktree.id === data.id && worktree.file === data.file;
        } catch (error) {
          if (denied(error)) return false;
          throw error;
        }
      }
      if (event.subject !== data?.id) return false;
      return Boolean((await list(context, event.subject))?.sheets.some((sheet) => sheet.id === data.sheetId));
    },
  };
}
