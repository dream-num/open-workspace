import type { ExecutionContext } from "@open-workspace/core/context";
import type { PlaceMemoryCategory, PlaceMemoryEntry, PlaceMemoryKind } from "@open-workspace/core/place-memory";
import { token } from "./module.ts";

/*
 * Ports for place-scoped memory (AX3; requirements-agent-host, AGH-015, AGH-016; HAT-09, HAT-10).
 *
 * Copilot owns the place-memory store and capabilities; Meet owns meeting series and Chat owns spaces.
 * Neither imports another:
 * - Meet provides `MEETING_SERIES_MEMORY_POLICY` and Chat provides `SPACE_MEMORY_POLICY`, each answering
 *   whether a caller may read, add to, or manage (edit/forget/clear) a place's memory.
 * - Copilot provides `PLACE_MEMORY`, which Meet and Chat call on-use to recall audience-safe notes for a
 *   space or recurring meeting opening and to purge notes following retention or deletion (CHAT-071).
 */

/** Access decision for a caller targeting a specific place's memory. */
export interface PlaceMemoryAccess {
  /** Whether the caller may read the place's memory. */
  read: boolean;
  /** Whether the caller may add a new audience-safe note to the place's memory. */
  add: boolean;
  /** Whether the caller may edit, forget, or clear notes (human host/co-host/manager only; never an agent). */
  manage: boolean;
  /** True when the caller must not learn whether the place exists (e.g. non-member or guest on an org space). */
  notFound?: boolean;
  /** Human-readable refusal reason when an action is not allowed. */
  reason?: string;
  /** Present when the caller is an appointed agent acting under an active, unheld AX1 delegation for this place. */
  appointment?: { delegationId: string; agentId: string };
}

/** Policy provided by the module that owns a place kind (`meet` for `meeting_series`, `chat` for `space`). */
export interface PlaceMemoryPolicy {
  readonly kind: PlaceMemoryKind;
  /** Evaluates the caller's live permissions for `placeId` in `context.workspace`. */
  authorize(context: ExecutionContext, placeId: string): Promise<PlaceMemoryAccess>;
  /** Optional retention window in milliseconds for notes in this place (AGH-015, CHAT-071). */
  retentionMs?(workspace: string, placeId: string): Promise<number | undefined>;
  /**
   * Optional live visibility filter for entries citing a source within the place (e.g. CHAT-004 history window
   * and removed-message hiding for Chat space messages). Returns only the entries this caller may see.
   */
  filterVisible?(context: ExecutionContext, placeId: string, entries: readonly PlaceMemoryEntry[]): Promise<PlaceMemoryEntry[]>;
}

/** Service provided by Copilot for recalling, formatting and purging place memory without touching personal memory. */
export interface PlaceMemoryService {
  /** Reads active, non-expired, non-archived entries for a single place (never returns personal memory). */
  recall(workspace: string, placeKind: PlaceMemoryKind, placeId: string, options?: { limit?: number; categories?: readonly PlaceMemoryCategory[] }): Promise<PlaceMemoryEntry[]>;
  /** Formats recalled place memory entries as sanitized data for a shared run's system prompt. */
  formatForPrompt(placeKind: PlaceMemoryKind, entries: readonly PlaceMemoryEntry[]): string;
  /** Formats a concise opening recap of decisions and open items for a recurring meeting occurrence (AGH-016). */
  openingRecap(entries: readonly PlaceMemoryEntry[], language?: string): string | undefined;
  /** Purges entries for a place (all entries when `before` is omitted, or entries older than `before` / expired). */
  purge(workspace: string, placeKind: PlaceMemoryKind, placeId?: string, before?: number): Promise<number>;
}

export const MEETING_SERIES_MEMORY_POLICY = token<PlaceMemoryPolicy>(
  "meet.place-memory-policy",
  "access and retention policy for a meeting series's place memory",
  "on-use",
);

export const SPACE_MEMORY_POLICY = token<PlaceMemoryPolicy>(
  "chat.place-memory-policy",
  "access and retention policy for a Chat space's place memory",
  "on-use",
);

export const PLACE_MEMORY = token<PlaceMemoryService>(
  "copilot.place-memory",
  "memory kept per meeting series and per space, strictly separate from personal memory",
  "on-use",
);
