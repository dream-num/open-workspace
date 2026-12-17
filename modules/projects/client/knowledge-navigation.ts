import { callCapability } from "@open-workspace/client-core/capabilities";
import { knowledgeCapabilities, type KnowledgePassage, type PassageAnchor } from "@open-workspace/core/knowledge";

/*
 * Decisions passage navigation for canonical `decision` anchors (BP89; Z.17 E.8, E.9).
 * Builds and parses deep links opening Decisions directly on a cited decision, exact option version,
 * or evidence item (`#/projects/<id>?option=<opt>&version=<ver>&evidence=<ev>&anchor=1` and
 * `#/projects?decision=<id>&option=<opt>&version=<ver>&evidence=<ev>`).
 */

export type DecisionAnchor = Extract<PassageAnchor, { kind: "decision" }>;

export interface DecisionAnchorTarget {
  decisionId: string;
  optionId?: string;
  version?: number;
  evidenceId?: string;
  revision?: string;
  passageId?: string;
  anchor: boolean;
}

function safeDecode(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds an internal hash href opening Decisions on the cited decision, optional option version,
 * and optional evidence item with GM3 anchor highlighting enabled (Z.17 E.8, E.9).
 */
export function decisionAnchorHref(
  anchor: DecisionAnchor,
  options?: { revision?: string; evidenceId?: string; passageId?: string },
): string {
  const params = new URLSearchParams();
  if (anchor.optionId) params.set("option", anchor.optionId);
  if (anchor.version !== undefined && Number.isInteger(anchor.version) && anchor.version >= 1) {
    params.set("version", String(anchor.version));
  }
  if (options?.revision?.trim()) params.set("revision", options.revision.trim());
  if (options?.evidenceId?.trim()) params.set("evidence", options.evidenceId.trim());
  if (options?.passageId?.trim()) params.set("passage", options.passageId.trim());
  params.set("anchor", "1");
  return `#/projects/${encodeURIComponent(anchor.decisionId)}?${params.toString()}`;
}

/** Navigates directly to a `decision` anchor in Decisions and returns its internal hash href. */
export function openDecisionAnchor(
  anchor: DecisionAnchor,
  options?: { revision?: string; evidenceId?: string; passageId?: string },
): string {
  const href = decisionAnchorHref(anchor, options);
  if (typeof location !== "undefined") {
    location.hash = href;
  }
  return href;
}

/**
 * Parses Decisions route paths and query parameters for `decision` anchor navigation.
 * Supports BOTH:
 *   - `#/projects/<id>?option=<optId>&version=<ver>&evidence=<evId>&revision=<rev>&anchor=1`
 *   - `#/projects?decision=<id>&option=<optId>&version=<ver>&evidence=<evId>&revision=<rev>`
 */
export function parseDecisionAnchorRoute(route: string): DecisionAnchorTarget | undefined {
  const normalized = route.replace(/^#/, "");
  const [rawPath, rawQuery = ""] = normalized.split("?", 2);
  const parts = rawPath.split("/").filter(Boolean);
  if (parts[0] !== "projects") return undefined;

  const params = new URLSearchParams(rawQuery);
  let decisionId: string | undefined;
  if (
    parts[1]
    && parts[1] !== "records"
    && parts[1] !== "p"
    && parts[1] !== "proposals"
    && parts[1] !== "new"
    && parts[1] !== "my-inferred"
    && parts[1] !== "precedents"
    && parts[1] !== "policies"
  ) {
    decisionId = safeDecode(parts[1]);
  } else {
    decisionId = params.get("decision")?.trim() || undefined;
  }
  if (!decisionId) return undefined;

  const optionId = params.get("option")?.trim() || undefined;
  const rawVer = params.get("version")?.trim();
  const parsedVer = rawVer ? Number(rawVer) : undefined;
  const version = parsedVer !== undefined && Number.isInteger(parsedVer) && parsedVer >= 1 ? parsedVer : undefined;
  const evidenceId = params.get("evidence")?.trim() || undefined;
  const revision = params.get("revision")?.trim() || undefined;
  const passageId = params.get("passage")?.trim() || undefined;
  const anchor =
    params.get("anchor") === "1"
    || Boolean(optionId)
    || version !== undefined
    || Boolean(evidenceId)
    || Boolean(passageId)
    || Boolean(params.get("decision"));

  return {
    decisionId,
    ...(optionId ? { optionId } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(evidenceId ? { evidenceId } : {}),
    ...(revision ? { revision } : {}),
    ...(passageId ? { passageId } : {}),
    anchor,
  };
}

/**
 * Resolves an opaque Knowledge passage ID for a `decision` anchor under live caller permissions
 * so clicking a search hit lands on the exact option version.
 */
export async function resolveDecisionPassageTarget(
  target: DecisionAnchorTarget,
): Promise<DecisionAnchorTarget> {
  if (!target.passageId || (target.optionId && target.version !== undefined)) {
    return target;
  }
  try {
    const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: target.passageId });
    if (passage.anchor.kind === "decision") {
      return {
        ...target,
        decisionId: passage.anchor.decisionId,
        ...(passage.anchor.optionId ? { optionId: passage.anchor.optionId } : {}),
        ...(passage.anchor.version !== undefined ? { version: passage.anchor.version } : {}),
        ...(passage.revision ? { revision: target.revision ?? passage.revision } : {}),
        anchor: true,
      };
    }
  } catch {
    // Live decision read & anchor resolution will report restricted / unavailable cleanly.
  }
  return target;
}
