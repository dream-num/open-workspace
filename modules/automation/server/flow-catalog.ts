import { TRACE_REFS_DRIVERS_EVENTS } from "@open-workspace/core/trace-propagation";
import { TABLE_RECORD_ADDED } from "@open-workspace/automation-contracts/tables";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import type { CatalogEntry } from "@open-workspace/core/capability";

/** The picker and the drafting model must agree about which functions and starters a person may choose. */
export function offeredFunction(entry: CatalogEntry, blocked: ReadonlySet<string>) {
  return entry.channels.includes("automation") && !blocked.has(entry.module) && entry.id !== "automation.approvals.step";
}

export function offeredStarter(type: string, blocked: ReadonlySet<string>) {
  return type !== chatPlatformEvents.mention.type && !type.startsWith("workspace.") &&
    (!type.startsWith("automation.") || type === TABLE_RECORD_ADDED || type === TRACE_REFS_DRIVERS_EVENTS.externalRefObserved) && !blocked.has(type.split(".")[0]);
}
