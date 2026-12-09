import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import { anchorQuoteOf, isPinnedAnchor, type PinnedAnchor } from "@open-workspace/core/anchors";
import {
  STANCE_KINDS,
  type DecisionRecord,
  type DecisionScope,
  type EvidenceKind,
  type StanceKind,
} from "@open-workspace/core/decisions";
import {
  normalizeAnchorQuote,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";

/*
 * Pure helper functions for the GM3 "Use as evidence" picker dialog (BP91; Z.17 E.16, DEC-BP-116, DEC-AT-109).
 * Contains zero DOM, React, or model calls so all payload, anchor, option-version, and filter logic can be
 * deterministically unit-tested under Node's test runner.
 */

export type UseAsEvidenceErrorKey =
  | "decisions.useAsEvidence.error.noDecision"
  | "decisions.useAsEvidence.error.invalidAnchor"
  | "decisions.useAsEvidence.error.missingStance";

export class UseAsEvidenceValidationError extends Error {
  readonly messageKey: UseAsEvidenceErrorKey;

  constructor(messageKey: UseAsEvidenceErrorKey) {
    super(messageKey);
    this.name = "UseAsEvidenceValidationError";
    this.messageKey = messageKey;
  }
}

export interface UseAsEvidenceFormValues {
  decisionId: string;
  kind: EvidenceKind;
  stance?: StanceKind | "";
  optionChoice?: string;
  scope?: DecisionScope | "";
  conditionsText?: string;
  summary?: string;
}

export interface AddDecisionEvidencePayload {
  decisionId: string;
  kind: EvidenceKind;
  stance?: StanceKind;
  optionId?: string;
  optionVersion?: number;
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  assertion: "stated";
  scope?: DecisionScope;
  conditions?: string[];
  summary?: string;
  metadata?: Record<string, unknown>;
}

export interface DescribedEvidenceTarget {
  anchorKind: PassageAnchor["kind"];
  sourceLabel?: string;
  quoteExact?: string;
}

const VALID_STANCES = new Set<string>(STANCE_KINDS);

/** Whether `userId` holds an editable participant role (owner, decider, or consulted) on `decision`. */
export function canContributeToDecision(
  decision: Pick<DecisionRecord, "ownerId" | "deciderIds" | "consultedIds">,
  userId: string | undefined,
): boolean {
  if (!userId) return true;
  return (
    decision.ownerId === userId
    || decision.deciderIds.includes(userId)
    || decision.consultedIds.includes(userId)
  );
}

/** Excludes withdrawn decisions and orders editable decisions ahead of read-only informed decisions. */
export function sortPickerDecisions(
  decisions: readonly DecisionRecord[],
  userId: string | undefined,
): DecisionRecord[] {
  const active = decisions.filter((d) => d.state !== "withdrawn");
  if (!userId) return active;
  const editable: DecisionRecord[] = [];
  const readOnly: DecisionRecord[] = [];
  for (const decision of active) {
    if (canContributeToDecision(decision, userId)) editable.push(decision);
    else readOnly.push(decision);
  }
  return [...editable, ...readOnly];
}

/** Picks the initial default decision: suggested match if present, else first editable decision, else first visible. */
export function pickDefaultDecision(
  decisions: readonly DecisionRecord[],
  suggestedDecisionId: string | undefined,
  userId: string | undefined,
): DecisionRecord | undefined {
  if (suggestedDecisionId) {
    const suggested = decisions.find((d) => d.id === suggestedDecisionId);
    if (suggested) return suggested;
  }
  return decisions.find((d) => canContributeToDecision(d, userId)) ?? decisions[0];
}

/** Splits comma- or newline-separated conditions into trimmed, deduplicated entries. */
export function parseConditionsInput(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\r\n,]+/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Parses an option-version selector value formatted as `<optionId>::<version>`. */
export function parseOptionChoice(choice: string | undefined): { optionId?: string; optionVersion?: number } {
  if (!choice || !choice.includes("::")) return {};
  const sep = choice.lastIndexOf("::");
  const optionId = choice.slice(0, sep).trim();
  const rawVersion = choice.slice(sep + 2).trim();
  if (!optionId) return {};
  const parsed = Number(rawVersion);
  const optionVersion = Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
  return {
    optionId,
    ...(optionVersion !== undefined ? { optionVersion } : {}),
  };
}

/** Returns the default `<optionId>::<currentVersion>` value for a decision, or `""` when it has no options. */
export function defaultOptionChoiceForDecision(decision: DecisionRecord | undefined): string {
  const first = decision?.options[0];
  if (!first) return "";
  return `${first.id}::${first.currentVersion}`;
}

/** Extracts display metadata (anchor kind, optional source label, and quote text) for previewing a target. */
export function describeEvidenceTarget(target: DecisionEvidenceMenuTarget): DescribedEvidenceTarget {
  const quote = normalizeAnchorQuote(target.quote) ?? anchorQuoteOf(target.anchor.anchor);
  const excerpt = target.excerpt?.trim() || undefined;
  const sourceLabel = target.title?.trim() || undefined;
  return {
    anchorKind: target.anchor.anchor.kind,
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(quote?.exact ? { quoteExact: quote.exact } : excerpt ? { quoteExact: excerpt } : {}),
  };
}

/** Filters eligible (non-withdrawn) decisions matching the user's search text by question, type, state, or options. */
export function filterPickerDecisions(
  decisions: readonly DecisionRecord[],
  query: string,
): DecisionRecord[] {
  const active = decisions.filter((d) => d.state !== "withdrawn");
  const needle = query.trim().toLowerCase();
  if (!needle) return active;
  return active.filter((d) => {
    if (d.question.toLowerCase().includes(needle)) return true;
    if (d.typeId && d.typeId.toLowerCase().includes(needle)) return true;
    if (d.state.toLowerCase().includes(needle)) return true;
    return d.options.some((opt) => opt.title.toLowerCase().includes(needle));
  });
}

/**
 * Builds the exact evidence-creation request payload from a menu target and dialog form state.
 * Always produces `assertion: "stated"` with zero AI/model involvement (DEC-AT-109).
 */
export function buildUseAsEvidencePayload(
  target: DecisionEvidenceMenuTarget,
  form: UseAsEvidenceFormValues,
): AddDecisionEvidencePayload {
  const decisionId = form.decisionId.trim();
  if (!decisionId) {
    throw new UseAsEvidenceValidationError("decisions.useAsEvidence.error.noDecision");
  }
  if (!isPinnedAnchor(target.anchor)) {
    throw new UseAsEvidenceValidationError("decisions.useAsEvidence.error.invalidAnchor");
  }

  let stance: StanceKind | undefined;
  if (form.kind === "position") {
    if (!form.stance || !VALID_STANCES.has(form.stance)) {
      throw new UseAsEvidenceValidationError("decisions.useAsEvidence.error.missingStance");
    }
    stance = form.stance as StanceKind;
  }

  const quote = normalizeAnchorQuote(target.quote)
    ?? anchorQuoteOf(target.anchor.anchor)
    ?? (target.excerpt?.trim() ? normalizeAnchorQuote({ exact: target.excerpt.trim() }) : undefined);

  const { optionId, optionVersion } = parseOptionChoice(form.optionChoice);
  const conditions = parseConditionsInput(form.conditionsText);
  const summary = form.summary?.trim() || undefined;
  const scope = form.scope ? form.scope : undefined;

  const metadata: Record<string, unknown> = {
    useAsEvidence: true,
    ...(target.sourceApp ? { sourceApp: target.sourceApp } : {}),
    ...(target.title?.trim() ? { sourceTitle: target.title.trim() } : {}),
  };

  return {
    decisionId,
    kind: form.kind,
    ...(stance ? { stance } : {}),
    ...(optionId ? { optionId } : {}),
    ...(optionVersion !== undefined ? { optionVersion } : {}),
    anchor: target.anchor,
    ...(quote ? { quote } : {}),
    assertion: "stated",
    ...(scope ? { scope } : {}),
    ...(conditions.length > 0 ? { conditions } : {}),
    ...(summary ? { summary } : {}),
    metadata,
  };
}
