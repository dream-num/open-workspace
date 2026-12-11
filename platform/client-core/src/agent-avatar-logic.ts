import type { AgentFace, AgentOwnerBadge, AgentOwnerState } from "@open-workspace/core/agent-face";
import { firstFace } from "@open-workspace/core/agent-face";

/*
 * Pure layout & fallback rules for the composite AgentAvatar (AGV0; AGV-001 to AGV-004).
 * Separated from React so Node's test runner verifies every sizing, brand-mark, and departed/erased fallback branch.
 */

/** Minimum main-circle diameter (in CSS px) where a bottom-right AgentFace badge stays legible. */
export const COMPOSITE_MIN_SIZE = 24;

export interface AgentAvatarModelInput {
  agentId: string;
  agentName: string;
  face?: AgentFace;
  size: number;
  still?: boolean;
  owner?: AgentOwnerBadge;
  /** Organization brand mark URL (Admin › Brand) when rendering an organization agent. */
  brandMarkUrl?: string | null;
  /** Organization display name fallback for initial-letter tile when no brand mark is set. */
  organizationName?: string | null;
  /** Force standalone AgentFace (e.g. Meet 96px stage tile that renders owner badge separately). */
  composite?: boolean;
}

export interface AgentAvatarModel {
  composite: boolean;
  resolvedFace: AgentFace;
  stillFace: boolean;
  ownerKind?: "person" | "organization";
  ownerName?: string;
  ownerImage?: string;
  ownerInitial: string;
  ownerState: AgentOwnerState;
  departed: boolean;
  erased: boolean;
  badgeSize: number;
  badgeFaceSize: number;
}

/** First display character of a person or organization name, uppercased; "?" when absent. */
export function ownerInitialOf(name?: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return "?";
  return ([...trimmed][0] ?? "?").toUpperCase();
}

/** Corner badge diameter (px): half the main avatar diameter, floor 14px, so the face in it stays legible. */
export function badgeSizeFor(size: number): number {
  return Math.max(14, Math.round(size * 0.5));
}

/** Resolves whether to render the composite owner-circle + AgentFace corner badge or standalone AgentFace. */
export function resolveAgentAvatarModel(input: AgentAvatarModelInput): AgentAvatarModel {
  const resolvedFace = input.face ?? firstFace(input.agentId);
  const owner = input.owner;
  const ownerState: AgentOwnerState = owner?.state ?? "active";
  const erased = ownerState === "erased";
  const departed = ownerState === "departed" || erased;
  const wantComposite = (input.composite ?? true) && input.size >= COMPOSITE_MIN_SIZE && Boolean(owner);

  let ownerName: string | undefined;
  let ownerImage: string | undefined;
  if (owner?.kind === "organization") {
    ownerName = owner.name?.trim() || input.organizationName?.trim() || undefined;
    ownerImage = owner.picture || input.brandMarkUrl || undefined;
  } else if (owner?.kind === "person") {
    ownerName = erased ? undefined : owner.name?.trim() || undefined;
    ownerImage = erased ? undefined : owner.picture || undefined;
  }

  const badgeSize = badgeSizeFor(input.size);
  // The round badge has no border: its white ring is drawn outside it, so the face fills the whole badge.
  const badgeFaceSize = badgeSize;
  return {
    composite: wantComposite,
    resolvedFace,
    stillFace: Boolean(input.still || departed),
    ownerKind: owner?.kind,
    ownerName,
    ownerImage,
    ownerInitial: ownerInitialOf(ownerName),
    ownerState,
    departed,
    erased,
    badgeSize,
    badgeFaceSize,
  };
}
