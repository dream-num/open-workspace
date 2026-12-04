/*
 * Memory kept per meeting series and per space (AX3; requirements-agent-host, AGH-012, AGH-015, AGH-016;
 * HAT-09, HAT-10): notes that belong to a shared place and stay with that place when another manager's or host's
 * agent is appointed.
 *
 * Hard invariant:
 * - Nothing from a person's personal memory (WSA-004, `copilot_agent_notes`) ever enters a place's memory.
 * - Nothing from a place's memory ever enters a person's personal memory.
 * - Every entry in a place's memory must come only from what everyone in the place could read (AX2).
 */

/** The shared places that keep their own memory: a meeting series (`meet.meeting`) or a Chat space (`chat.conversation`). */
export const placeMemoryKinds = ["meeting_series", "space"] as const;
export type PlaceMemoryKind = (typeof placeMemoryKinds)[number];

/**
 * The kinds of note a place keeps (AGH-015):
 * - Meeting series: decisions, open action items, parked items, host preferences, and general notes.
 * - Space: rules, frequent questions, who answers what (`contact`), open items, decisions, and general notes.
 */
export const placeMemoryCategories = [
  "decision",
  "action_item",
  "parked",
  "preference",
  "rule",
  "faq",
  "contact",
  "open_item",
  "note",
] as const;
export type PlaceMemoryCategory = (typeof placeMemoryCategories)[number];

/** Where a place memory entry came from: always an audience-safe source of the place or an explicit host/manager note. */
export const placeMemorySourceKinds = ["call", "message", "minutes", "manual"] as const;
export type PlaceMemorySourceKind = (typeof placeMemorySourceKinds)[number];

/** Provenance recorded on every place memory entry: who/which agent wrote it and which occurrence or message it came from. */
export interface PlaceMemoryProvenance {
  sourceKind: PlaceMemorySourceKind;
  /** The call id, message id, or minutes id within the place, when the entry came from one. */
  sourceId?: string;
  /** The user id of the human who wrote it, or the agent id when an appointed agent recorded it. */
  writtenBy: string;
  /** Whether a person or an appointed agent wrote the entry. */
  writtenByKind: "person" | "agent";
  /** The agent account or service account id when written by an appointed agent. */
  agentId?: string;
  /** The AX1 delegation id under which an appointed agent wrote the entry. */
  delegationId?: string;
}

/** One remembered note belonging to a meeting series or a Chat space. */
export interface PlaceMemoryEntry {
  id: string;
  placeKind: PlaceMemoryKind;
  placeId: string;
  category: PlaceMemoryCategory;
  text: string;
  provenance: PlaceMemoryProvenance;
  version: number;
  createdAt: number;
  updatedAt: number;
  /** Optional expiry in milliseconds since 1970 (follows place retention when set). */
  expiresAt?: number;
  /** When archived, in milliseconds since 1970; archived entries are excluded from agent context. */
  archivedAt?: number;
}

/** Longest single place memory note in characters (matches personal memory `AGENT_NOTE_MAX`). */
export const PLACE_MEMORY_TEXT_MAX = 1_000;
/** Maximum active notes kept per place (matches personal memory `AGENT_NOTES_MAX`). */
export const PLACE_MEMORY_MAX = 200;
/** Maximum notes injected into an appointed agent's prompt context for a place. */
export const PLACE_MEMORY_PROMPT_MAX = 50;

export const isPlaceMemoryKind = (value: unknown): value is PlaceMemoryKind =>
  typeof value === "string" && (placeMemoryKinds as readonly string[]).includes(value);

export const isPlaceMemoryCategory = (value: unknown): value is PlaceMemoryCategory =>
  typeof value === "string" && (placeMemoryCategories as readonly string[]).includes(value);

export const isPlaceMemorySourceKind = (value: unknown): value is PlaceMemorySourceKind =>
  typeof value === "string" && (placeMemorySourceKinds as readonly string[]).includes(value);
